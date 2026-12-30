import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveLogFindLine, liveLogSearchLine, liveLogTail } from "../src/engine/state.js";
import { JIRA_POST_LOG_KEYS, JiraPostLog, WORK_POST_LOG_KEYS, compactKeys } from "../src/queue/jira-post-log.js";
import { rejectedOf, withRejected } from "../src/queue/jira-replies.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jira-reply-storage-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const keys = (n: number): string[] => Array.from({ length: n }, (_, i) => `k${i}`);
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("JiraPostLog limits", () => {
  it("refuses 101 keys and a 121-character key; memory and file stay as they were", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.add("r1", "started")).toBe(true);
    const bytes = readFileSync(file, "utf8");
    expect(log.replace("r1", keys(101))).toBe(false);
    expect(log.problem).toMatch(/more than 100 keys/);
    expect(log.keys("r1")).toEqual(["started"]);
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(log.add("r1", "x".repeat(121))).toBe(false);
    expect(log.keys("r1")).toEqual(["started"]);
    expect(log.add("r2", "started")).toBe(true);
    expect(new JiraPostLog(file).problem).toBeUndefined();
  });

  it("saves exactly 100 keys and reopens them; strict mode takes 150", () => {
    const file = join(dir, "posts.json");
    expect(new JiraPostLog(file).replace("r1", keys(JIRA_POST_LOG_KEYS))).toBe(true);
    const back = new JiraPostLog(file);
    expect(back.problem).toBeUndefined();
    expect(back.keys("r1")).toEqual(keys(100));
    const strictFile = join(dir, "work.json");
    expect(new JiraPostLog(strictFile, "work source post log", true).replace("r1", keys(150))).toBe(true);
    const again = new JiraPostLog(strictFile, "work source post log", true);
    expect(again.blocked).toBe(false);
    expect(again.keys("r1")).toHaveLength(150);
    expect(new JiraPostLog(strictFile, "work source post log", true).replace("r1", keys(WORK_POST_LOG_KEYS + 1))).toBe(false);
  });

  it("compacts a file written with too many keys on a run and keeps the other runs", () => {
    const file = join(dir, "posts.json");
    const many = ["started", "needs_info-0", ...Array.from({ length: 120 }, (_, i) => `rejected:${100 + i}`)];
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: many, r2: ["started"] } }));
    const log = new JiraPostLog(file);
    expect(log.problem).toBeUndefined();
    expect(log.keys("r1")).toEqual(["started", "needs_info-0", ...range(133, 219).map((n) => `rejected:${n}`), "rejected:upto-219"]);
    expect(log.keys("r2")).toEqual(["started"]);
  });

  it("starts a run empty, says so, and keeps the file, when its keys cannot be compacted", () => {
    const file = join(dir, "posts.json");
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: keys(150), r2: ["started"] } }));
    const before = readFileSync(file, "utf8");
    const log = new JiraPostLog(file);
    expect(log.problem).toMatch(/could not be compacted/);
    expect(log.keys("r1")).toEqual([]);
    expect(log.keys("r2")).toEqual(["started"]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("rejected replies", () => {
  it("a record without the format key reads a numeric exact key as a mark: every numeric id up to the largest (the #2062 meaning)", () => {
    const rejected = rejectedOf(["rejected:11", "rejected:15", "started"]);
    expect(["11", "13", "15", "16"].map((id) => rejected(id))).toEqual([true, true, true, false]);
    expect(["11", "160", "161"].map((id) => rejectedOf(["started", "rejected:160"])(id))).toEqual([true, true, false]);
  });

  it("a record with the format key rejects an exact key for that comment only", () => {
    const rejected = rejectedOf(["started", "rejected:format-exact", "rejected:12"]);
    expect(["11", "12", "13"].map((id) => rejected(id))).toEqual([false, true, false]);
    const range = rejectedOf(["started", "rejected:format-exact", "rejected:upto-160"]);
    expect(["11", "160", "161"].map((id) => range(id))).toEqual([true, true, false]);
  });

  it("the first rejection added to an older record keeps its old mark as an upto key", () => {
    const keys = withRejected(["started", "rejected:160"], ["200"]);
    expect(keys).toEqual(expect.arrayContaining(["rejected:format-exact", "rejected:upto-160", "rejected:200"]));
    const rejected = rejectedOf(keys);
    expect(["11", "160", "170", "200"].map((id) => rejected(id))).toEqual([true, true, false, true]);
    expect(withRejected(["started"], [])).toEqual(["started"]);
  });

  it("reads rejected:upto- as every numeric id up to it", () => {
    const rejected = rejectedOf(["rejected:upto-160"]);
    expect([rejected("11"), rejected("160"), rejected("161"), rejected("abc")]).toEqual([true, true, false, false]);
  });

  it("keeps a non-numeric id on its own key", () => {
    const rejected = rejectedOf(["rejected:abc", "abc"]);
    expect(rejected("abc")).toBe(true);
    expect(rejected("abd")).toBe(false);
    expect(rejected("5")).toBe(false);
  });

  it("adds one exact key for each id that is not there yet", () => {
    expect(withRejected(["started", "rejected:format-exact", "rejected:11"], ["11", "20", "x"])).toEqual(["started", "rejected:format-exact", "rejected:11", "rejected:20", "rejected:x"]);
    // an older record gets its mark as an upto key, then the format key
    expect(withRejected(["started", "rejected:11"], ["20"])).toEqual(["started", "rejected:11", "rejected:upto-11", "rejected:format-exact", "rejected:20"]);
  });

  it("an old log with three exact keys reopens unchanged and a version-1 reader reads exactly those", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started"], ["11", "12", "13"]))).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> };
    const v1 = new Set(raw.runs.r1!.filter((k) => k.startsWith("rejected:")).map((k) => k.slice("rejected:".length)));
    expect([...v1].filter((k) => /^\d+$/.test(k))).toEqual(["11", "12", "13"]);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["started", "rejected:format-exact", "rejected:11", "rejected:12", "rejected:13"]);
  });

  it("150 rejected ids stay within what a version-1 reader accepts, and are still read as rejected", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    const ids = Array.from({ length: 150 }, (_, i) => String(11 + i));
    expect(log.replace("r1", withRejected(["started", "needs_info-0"], ids))).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> };
    expect(raw.runs.r1!.length).toBeLessThanOrEqual(100);
    expect(raw.runs.r1!.every((k) => k.length <= 120)).toBe(true);
    const rejected = rejectedOf(new JiraPostLog(file).keys("r1"));
    expect([rejected("11"), rejected("160"), rejected("161")]).toEqual([true, true, false]);
  });
});

describe("compactKeys", () => {
  it("keeps exact rejected keys while they fit, and always folds ignored keys", () => {
    expect(compactKeys(["a", "rejected:11", "ignored:5", "rejected:12", "ignored:9"], 100)).toEqual(["a", "rejected:11", "rejected:12", "ignored:9"]);
  });
  it("folds the rejected keys only when over the limit, with an older upto key", () => {
    expect(compactKeys(["a", "rejected:11", "rejected:upto-50", "rejected:12"], 3)).toEqual(["a", "rejected:50", "rejected:upto-50"]);
  });
  it("adds the exact top key to an upto-only record and the upto key to a lone exact key (a #2065 or #2062 record, rewritten)", () => {
    expect(compactKeys(["started", "rejected:upto-160"], 100)).toEqual(["started", "rejected:upto-160", "rejected:160"]);
    expect(compactKeys(["started", "rejected:160"], 100)).toEqual(["started", "rejected:160", "rejected:upto-160"]);
  });
  it("a marked record keeps a lone exact key as it is, and compacting twice gives the same", () => {
    const marked = ["started", "rejected:format-exact", "rejected:12"];
    expect(compactKeys(marked, 100)).toEqual(marked);
    const once = compactKeys(["started", "rejected:format-exact", "rejected:upto-5", "rejected:12"], 100);
    expect(compactKeys(once, 100)).toEqual(once);
  });
  it("a fold keeps the upto key, the top exact key, and 10 keys free", () => {
    const ids = range(11, 160).map((n) => `rejected:${n}`);
    const out = compactKeys(["started", "needs_info-0", ...ids], 100);
    expect(out.length).toBeLessThanOrEqual(90);
    expect(out).toContain("rejected:upto-160");
    expect(out).toContain("rejected:160");
    expect(out.every((k) => k.length <= 120)).toBe(true);
  });
  it("compacting again changes nothing, also with ignored keys and notes", () => {
    const ids = range(11, 160).map((n) => `rejected:${n}`);
    for (const input of [
      ["started", ...ids],
      ["started", "ignored:5", "note:7:unmapped:3", ...ids, "ignored:9"],
      ["started", "rejected:upto-50", "ignored:4"],
      ["started", "rejected:12"],
    ]) {
      const once = compactKeys(input, 100);
      expect(compactKeys(once, 100)).toEqual(once);
    }
  });
  it("returns the keys unfolded when even the folded keys would not fit (the log refuses them)", () => {
    const input = [...keys(100), "rejected:11", "rejected:12"];
    expect(compactKeys(input, 100)).toEqual(input);
    const log = new JiraPostLog(join(dir, "posts.json"));
    expect(log.replace("r1", input)).toBe(false);
    expect(log.keys("r1")).toEqual([]);
  });
});

describe("liveLogTail", () => {
  it("is empty for a missing or an empty file", () => {
    expect(liveLogTail(dir)).toEqual({ size: 0, endsWithNewline: true });
    writeFileSync(join(dir, "live.log"), "");
    expect(liveLogTail(dir)).toEqual({ size: 0, endsWithNewline: true });
  });
  it("tells whether the last line is ended", () => {
    writeFileSync(join(dir, "live.log"), "ab\n");
    expect(liveLogTail(dir)).toEqual({ size: 3, endsWithNewline: true });
    writeFileSync(join(dir, "live.log"), "ab");
    expect(liveLogTail(dir)).toEqual({ size: 2, endsWithNewline: false });
  });
});

describe("liveLogSearchLine", () => {
  const line = "· Jira: a note (comment 11)";
  const put = (text: string) => writeFileSync(join(dir, "live.log"), text);
  const size = Buffer.byteLength(`${line}\n`);
  it("finds the line, and says done for a missing file or `from` at the end", () => {
    expect(liveLogSearchLine(dir, 0, line)).toMatchObject({ found: false, done: true, read: 0 });
    put(`ab\n${line}\n`);
    expect(liveLogSearchLine(dir, 0, line)).toMatchObject({ found: true, at: 3 });
    expect(liveLogSearchLine(dir, 3 + size, line)).toMatchObject({ found: false, done: true });
  });
  it("a miss inside the window says not done, and going on from `next` finds a line across the chunk edge", () => {
    const pad = "x".repeat(300) + "\n";
    put(`${pad}${line}\n`);
    const first = liveLogSearchLine(dir, 0, line, 320);
    expect(first.found).toBe(false);
    if (first.found) return;
    expect(first.done).toBe(false);
    expect(first.next).toBeGreaterThan(0);
    expect(first.next).toBeLessThanOrEqual(pad.length);
    expect(liveLogSearchLine(dir, first.next, line, 320)).toMatchObject({ found: true, at: pad.length });
  });
  it("raises a window smaller than the line, so every call makes progress", () => {
    put(`${"x".repeat(50)}\n${line}\n`);
    const res = liveLogSearchLine(dir, 0, line, 1);
    expect(res.found === false && res.next).toBeGreaterThan(0);
  });
});

describe("liveLogFindLine", () => {
  const line = "· Jira: a note (comment 11)";
  const put = (text: string) => writeFileSync(join(dir, "live.log"), text);
  it("is undefined for a missing file", () => {
    expect(liveLogFindLine(dir, 0, line)).toBeUndefined();
  });
  it("finds the line at `from` and at a later line start", () => {
    put(`${line}\nab\n${line}\n`);
    expect(liveLogFindLine(dir, 0, line)).toBe(0);
    const second = Buffer.byteLength(`${line}\nab\n`);
    expect(liveLogFindLine(dir, 1, line)).toBe(second);
    expect(liveLogFindLine(dir, second, line)).toBe(second);
  });
  it("finds a line at the start of the log, and a later one behind a partial line that was ended", () => {
    put(`part\n${line}\n`);
    expect(liveLogFindLine(dir, 2, line)).toBe(5);
  });
  it("does not match inside a line, on a longer line, on a fragment, or after a prefix that has no newline", () => {
    put(`x${line}\n`);
    expect(liveLogFindLine(dir, 0, line)).toBeUndefined();
    expect(liveLogFindLine(dir, 1, line)).toBeUndefined();
    put(`${line} more\n`);
    expect(liveLogFindLine(dir, 0, line)).toBeUndefined();
    put(line.slice(0, 12));
    expect(liveLogFindLine(dir, 0, line)).toBeUndefined();
  });
  it("is undefined for a line beyond the window and for `from` beyond the end, and reads no more than its window", () => {
    const pad = "x".repeat(300) + "\n";
    put(`${pad}${line}\n`);
    expect(liveLogFindLine(dir, 0, line, 100)).toBeUndefined();
    expect(liveLogFindLine(dir, 0, line, 1000)).toBe(pad.length);
    expect(liveLogFindLine(dir, 100_000, line)).toBeUndefined();
  });
  it("finds a line far into a large log from its own place", () => {
    const pad = "x".repeat(200_000) + "\n";
    put(`${pad}${line}\n${"z\n".repeat(100_000)}`);
    expect(liveLogFindLine(dir, pad.length, line)).toBe(pad.length);
    expect(liveLogFindLine(dir, 0, line)).toBeUndefined();
  });
});

describe("a legacy log with a full run", () => {
  it("keeps a 100-key file as it is on read, and folds the rejected keys when an ignored key and its note must fit", () => {
    const file = join(dir, "posts.json");
    const legacy = ["started", "needs_info-0", ...Array.from({ length: 98 }, (_, i) => `rejected:${11 + i}`)];
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: legacy } }));
    const log = new JiraPostLog(file);
    expect(log.problem).toBeUndefined();
    expect(log.replace("r1", [...log.keys("r1"), "ignored:200", "note:200:unmapped:0"])).toBe(true);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["started", "needs_info-0", "note:200:unmapped:0", ...range(24, 108).map((n) => `rejected:${n}`), "rejected:upto-108", "ignored:200"]);
  });

  it("add compacts a full run of 99 rejected keys and succeeds", () => {
    const file = join(dir, "posts.json");
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started", ...Array.from({ length: 99 }, (_, i) => `rejected:${11 + i}`)] } }));
    const log = new JiraPostLog(file);
    expect(log.add("r1", "plan-1")).toBe(true);
    expect(log.keys("r1")).toEqual(["started", "plan-1", ...range(23, 109).map((n) => `rejected:${n}`), "rejected:upto-109"]);
  });

  it("keeps a full 100-key record with 99 other keys and rejected:160, reopened and not dropped, and refuses a key that would not fit", () => {
    const file = join(dir, "posts.json");
    const full = ["started", ...Array.from({ length: 98 }, (_, i) => `plan-${i + 1}`), "rejected:160"];
    expect(full).toHaveLength(100);
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: full } }));
    const log = new JiraPostLog(file);
    expect(log.problem).toBeUndefined();
    expect(log.keys("r1")).toEqual(full);
    expect(log.add("r1", "plan-99")).toBe(false);
    expect(log.keys("r1")).toEqual(full);
    expect((JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> }).runs.r1).toEqual(full);
  });

  it("refuses one key more on 100 keys that cannot be compacted", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.replace("r1", keys(100))).toBe(true);
    expect(log.add("r1", "one-more")).toBe(false);
    expect(log.keys("r1")).toHaveLength(100);
  });
});
