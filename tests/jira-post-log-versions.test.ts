import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { JiraPostLog } from "../src/queue/jira-post-log.js";
import { rejectedOf, withRejected } from "../src/queue/jira-replies.js";

// Frozen copies of how older builds read the post log. They stay as they are, whatever the code does.
const v1948 = (keys: readonly string[]) => {
  const exact = new Set(keys.filter((k) => k.startsWith("rejected:")).map((k) => k.slice("rejected:".length)));
  return (id: string) => exact.has(id);
};
/** #2062: the largest numeric `rejected:<n>` key is a watermark: every numeric id up to it was rejected. */
const v2062 = (keys: readonly string[]) => {
  const marks = keys.map((k) => /^rejected:(\d+)$/.exec(k)?.[1]).filter((m): m is string => m !== undefined).map((m) => BigInt(m));
  const top = marks.reduce<bigint | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);
  return (id: string) => top !== undefined && /^\d+$/.test(id) && BigInt(id) <= top;
};
/** #2065: an exact key, or a numeric id up to the `rejected:upto-` key. */
const v2065 = (keys: readonly string[]) => {
  const ups = keys.map((k) => /^rejected:upto-(\d+)$/.exec(k)?.[1]).filter((m): m is string => m !== undefined).map((m) => BigInt(m));
  const top = ups.reduce<bigint | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);
  const exact = new Set(keys);
  return (id: string) => exact.has(`rejected:${id}`) || (top !== undefined && /^\d+$/.test(id) && BigInt(id) <= top);
};
/** #2070: the largest numeric `rejected:` key, exact or `upto`, is a mark; every numeric id up to it was rejected. */
const v2070 = (keys: readonly string[]) => {
  const marks = keys.map((k) => /^rejected:(?:upto-)?(\d+)$/.exec(k)?.[1]).filter((m): m is string => m !== undefined).map((m) => BigInt(m));
  const top = marks.reduce<bigint | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined);
  const exact = new Set(keys);
  return (id: string) => exact.has(`rejected:${id}`) || (top !== undefined && /^\d+$/.test(id) && BigInt(id) <= top);
};
const frozenSchema = z.object({ version: z.literal(1), runs: z.record(z.string(), z.array(z.string().max(120)).max(100)) }).strict();

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jira-post-versions-"));
  file = join(dir, "posts.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ids = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
const onDisk = (): string[] => {
  const parsed = frozenSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  return parsed.runs.r1!;
};

describe("the post log across versions", () => {
  it("150 rejected ids: the old schema accepts the file, every reader that can hold the range rejects all of them, none rejects 161", () => {
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started", "needs_info-0"], ids(11, 160)))).toBe(true);
    const keys = onDisk();
    expect(keys.length).toBeLessThanOrEqual(100);
    expect(keys).toEqual(expect.arrayContaining(["rejected:upto-160", "rejected:160"]));
    for (const read of [v2062(keys), v2065(keys), v2070(keys), rejectedOf(keys)]) {
      expect(ids(11, 160).every((id) => read(id))).toBe(true);
      expect(read("161")).toBe(false);
    }
    // Rollback to #1948 (exact keys only) is NOT supported: it can hold only the newest exact keys, so it rejects exactly those
    // and offers the older ids again. This pins that behaviour, so it is not hidden.
    const old = v1948(keys);
    expect(ids(11, 160).filter((id) => old(id))).toEqual(ids(75, 160));
    expect(old("161")).toBe(false);
    expect(keys.length).toBeLessThanOrEqual(90);
  });

  it("the supported way back is the last release: its reader accepts the folded file, and after a round trip every id is still rejected", () => {
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started", "needs_info-0"], ids(11, 160)))).toBe(true);
    // the release (release-2026-12-29) reads the file with this schema and writes the same runs back unchanged
    const parsed = frozenSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    writeFileSync(file, JSON.stringify(parsed));
    const again = new JiraPostLog(file);
    expect(again.problem).toBeUndefined();
    const read = rejectedOf(again.keys("r1"));
    expect(ids(11, 160).every((id) => read(id))).toBe(true);
    expect(read("161")).toBe(false);
  });

  it("an exact rejection written by this build applies to that comment only; the frozen readers reject at least it", () => {
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started"], ["12"]))).toBe(true);
    const keys = onDisk();
    expect(keys).toContain("rejected:format-exact");
    const read = rejectedOf(keys);
    expect([read("11"), read("12"), read("13")]).toEqual([false, true, false]);
    for (const old of [v2062(keys), v2065(keys), v2070(keys), v1948(keys)]) expect(old("12")).toBe(true);
    // reopened: the meaning is kept
    expect(rejectedOf(new JiraPostLog(file).keys("r1"))("11")).toBe(false);
  });

  it("a log of the #2062 build (one mark key) keeps its meaning in this build, and is read by #2065 after a rewrite", () => {
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started", "needs_info-0", "rejected:160"] } }));
    const log = new JiraPostLog(file);
    const read = rejectedOf(log.keys("r1"));
    expect([read("11"), read("160"), read("161")]).toEqual([true, true, false]);
    expect(log.add("r1", "plan-1")).toBe(true);
    const keys = onDisk();
    expect(v2065(keys)("11")).toBe(true);
    expect(v2065(keys)("161")).toBe(false);
  });

  it("a log of the #2065 build (only an upto key) gains the exact top key at the next write, so #2062 reads the full range", () => {
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started", "rejected:upto-160"] } }));
    const log = new JiraPostLog(file);
    expect(log.add("r1", "plan-1")).toBe(true);
    const keys = onDisk();
    expect(keys).toContain("rejected:160");
    expect(v2062(keys)("11")).toBe(true);
    expect(v2062(keys)("161")).toBe(false);
  });

  it("a log under the limit is written with its exact keys: #1948 sees exactly those, this build reads exactly those", () => {
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started"], ["11", "15"]))).toBe(true);
    const keys = onDisk();
    const old = v1948(keys);
    expect(["11", "13", "15"].map((id) => old(id))).toEqual([true, false, true]);
    expect(["11", "13", "15", "16"].map((id) => rejectedOf(keys)(id))).toEqual([true, false, true, false]);
    for (const read of [v2062(keys), v2065(keys), v2070(keys)]) expect([read("11"), read("15")]).toEqual([true, true]);
  });

  it("a non-numeric id stays exact for every reader", () => {
    const keys = withRejected(["started"], ["abc"]);
    for (const read of [v1948(keys), v2065(keys), rejectedOf(keys)]) {
      expect(read("abc")).toBe(true);
      expect(read("abd")).toBe(false);
    }
  });
});
