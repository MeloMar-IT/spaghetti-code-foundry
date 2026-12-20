import { describe, expect, it } from "vitest";
import { FixRunReads, READ_COOLDOWN_MS } from "../src/monitor/fix-reads.js";

const SHA = "a".repeat(40);
const T = 1_000_000;
const COOL = READ_COOLDOWN_MS;
const withCommit = () => ({ history: [{ id: "hotfix_done", ok: true, output: `MAIN: ${SHA}` }] });
const noCommit = () => ({ history: [] });
const broken = (): never => {
  throw new Error("run.json cannot be read");
};

const setup = (tries?: number, cooldownMs?: number) => {
  const lines: string[] = [];
  return { lines, reads: new FixRunReads((l) => void lines.push(l), tries, cooldownMs) };
};
const exhaust = (reads: FixRunReads, at = T) => {
  for (let i = 0; i < 3; i++) reads.load("r1", broken, at);
};

describe("FixRunReads", () => {
  it("returns the commit of a run that can be read", () => {
    const { reads, lines } = setup();
    expect(reads.load("r1", withCommit, T)).toBe(SHA);
    expect([reads.readable("r1", T), reads.undecided("r1")]).toEqual([true, true]);
    expect(lines).toEqual([]);
  });

  it("never reads a run without a commit again", () => {
    const { reads, lines } = setup();
    expect(reads.load("r1", noCommit, T)).toBeUndefined();
    expect([reads.readable("r1", T + 10 * COOL), reads.undecided("r1")]).toEqual([false, false]);
    expect(lines).toEqual([]);
  });

  it("reads again after one failure", () => {
    const { reads } = setup();
    expect(reads.load("r1", broken, T)).toBeUndefined();
    expect([reads.readable("r1", T), reads.undecided("r1")]).toEqual([true, true]);
    expect(reads.load("r1", withCommit, T)).toBe(SHA);
  });

  it("waits out the cooldown after three failures, and logs it once", () => {
    const { reads, lines } = setup();
    exhaust(reads);
    expect([reads.readable("r1", T), reads.readable("r1", T + COOL - 1), reads.readable("r1", T + COOL)]).toEqual([false, false, true]);
    expect(reads.undecided("r1")).toBe(false);
    expect(lines).toEqual(["run r1 cannot be read for its fix commit after 3 tries: run.json cannot be read; it is read again every 6 hours"]);
  });

  it("waits again after a failed retry, without a second line", () => {
    const { reads, lines } = setup();
    exhaust(reads);
    reads.load("r1", broken, T + COOL);
    expect([reads.readable("r1", T + COOL), reads.readable("r1", T + 2 * COOL)]).toEqual([false, true]);
    expect(lines).toHaveLength(1);
  });

  it("takes the commit, or the lack of one, from a later retry", () => {
    const found = setup();
    exhaust(found.reads);
    expect(found.reads.load("r1", withCommit, T + COOL)).toBe(SHA);
    const none = setup();
    exhaust(none.reads);
    none.reads.load("r1", noCommit, T + COOL);
    expect(none.reads.readable("r1", T + 10 * COOL)).toBe(false);
  });

  it("logs a run once, also when its tries run out again after a read that worked", () => {
    const { reads, lines } = setup();
    exhaust(reads);
    reads.load("r1", withCommit, T + COOL);
    exhaust(reads, T + 2 * COOL);
    expect(reads.readable("r1", T + 2 * COOL)).toBe(false);
    expect(lines).toHaveLength(1);
  });

  it("counts a missing run as a failed read", () => {
    const { reads, lines } = setup();
    for (let i = 0; i < 3; i++) reads.load("r1", () => undefined, T);
    expect(reads.readable("r1", T)).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no such run");
  });

  it("lastTry gives the time of the last failed read, 0 when never read or after a read that worked", () => {
    const { reads } = setup();
    expect(reads.lastTry("r1")).toBe(0);
    reads.load("r1", broken, T);
    expect(reads.lastTry("r1")).toBe(T);
    reads.load("r1", broken, T + 5);
    expect(reads.lastTry("r1")).toBe(T + 5);
    reads.load("r1", broken, T + 6);
    reads.load("r1", broken, T + COOL + 6);
    expect(reads.lastTry("r1")).toBe(T + COOL + 6);
    reads.load("r1", withCommit, T + 2 * COOL + 6);
    expect(reads.lastTry("r1")).toBe(0);
    reads.load("r2", noCommit, T);
    expect(reads.lastTry("r2")).toBe(0);
  });

  const fail = (reads: FixRunReads, dirName: string, at: number, times = 3) => {
    for (let i = 0; i < times; i++) reads.load(dirName, broken, at);
  };

  it("toRead keeps the newest-first order of runs never read", () => {
    const { reads } = setup();
    expect(reads.toRead(["a", "b", "c"], T)).toEqual(["a", "b", "c"]);
  });

  it("toRead leaves out a run without a commit and a run in its cooldown", () => {
    const { reads } = setup();
    reads.load("a", noCommit, T);
    fail(reads, "b", T);
    expect(reads.toRead(["a", "b", "c"], T)).toEqual(["c"]);
    expect(reads.toRead(["a", "b", "c"], T + COOL)).toEqual(["c", "b"]);
  });

  it("toRead keeps a newest run in its first tries first", () => {
    const { reads } = setup();
    fail(reads, "a", T, 1);
    expect(reads.toRead(["a", "b"], T)).toEqual(["a", "b"]);
  });

  it("toRead puts a run whose tries ran out after an older run never read (#1667)", () => {
    const { reads } = setup();
    fail(reads, "a", T);
    expect(reads.toRead(["a", "b"], T + COOL)).toEqual(["b", "a"]);
  });

  it("toRead reads the run tried longest ago first among runs whose tries ran out", () => {
    const { reads } = setup();
    fail(reads, "a", T + 10);
    fail(reads, "b", T);
    expect(reads.toRead(["a", "b"], T + 10 + COOL)).toEqual(["b", "a"]);
    const same = setup().reads;
    fail(same, "a", T);
    fail(same, "b", T);
    expect(same.toRead(["a", "b"], T + COOL)).toEqual(["a", "b"]);
  });

  it("takes its own number of tries and cooldown", () => {
    const { reads } = setup(2, 1000);
    reads.load("r1", broken, T);
    expect(reads.readable("r1", T)).toBe(true);
    reads.load("r1", broken, T);
    expect([reads.readable("r1", T + 999), reads.readable("r1", T + 1000)]).toEqual([false, true]);
  });
});
