import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendLiveLogCheckedAsync, liveLogFindLine, liveLogSearchLine, liveLogSearchLineAsync, liveLogTail, liveLogTailAsync } from "../src/engine/state.js";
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
    const keys = withRejected(["started", "rejected:160"], ["200"], ["170", "200"]);
    expect(keys).toEqual(expect.arrayContaining(["rejected:format-exact", "rejected:upto-160", "rejected:200"]));
    const rejected = rejectedOf(keys);
    expect(["11", "160", "170", "200"].map((id) => rejected(id))).toEqual([true, true, false, true]);
    expect(withRejected(["started"], [], [])).toEqual(["started"]);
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
    expect(withRejected(["started", "rejected:format-exact", "rejected:11"], ["11", "20", "x"], [])).toEqual(["started", "rejected:format-exact", "rejected:11", "rejected:20", "rejected:x"]);
    // an older record gets its mark as an upto key, then the format key
    expect(withRejected(["started", "rejected:11"], ["20"], [])).toEqual(["started", "rejected:11", "rejected:upto-11", "rejected:format-exact", "rejected:20"]);
  });

  it("an old log with three exact keys reopens unchanged and a version-1 reader reads exactly those", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started"], ["11", "12", "13"], []))).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> };
    const v1 = new Set(raw.runs.r1!.filter((k) => k.startsWith("rejected:")).map((k) => k.slice("rejected:".length)));
    expect([...v1].filter((k) => /^\d+$/.test(k))).toEqual(["11", "12", "13"]);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["started", "rejected:format-exact", "rejected:11", "rejected:12", "rejected:13"]);
  });

  it("150 rejected ids stay within what a version-1 reader accepts, and are still read as rejected", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    const ids = Array.from({ length: 150 }, (_, i) => String(11 + i));
    expect(log.replace("r1", withRejected(["started", "needs_info-0"], ids, ["10", ...ids]))).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> };
    expect(raw.runs.r1!.length).toBeLessThanOrEqual(100);
    expect(raw.runs.r1!.every((k) => k.length <= 120)).toBe(true);
    expect(raw.runs.r1).toContain("rejected:range-11-160");
    expect(raw.runs.r1!.some((k) => k.startsWith("rejected:upto-"))).toBe(false);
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

describe("rejected ranges", () => {
  const FORMAT = "rejected:format-exact";
  it("rejectedOf reads a range: its ends and inside, not the ids next to it; a malformed or non-numeric one rejects nothing", () => {
    const r = rejectedOf(["started", FORMAT, "rejected:range-12-160"]);
    expect(["11", "12", "100", "160", "161", "abc"].map((id) => r(id))).toEqual([false, true, true, true, false, false]);
    const bad = rejectedOf(["started", FORMAT, "rejected:range-160-12", "rejected:range-a-5"]);
    expect(["12", "100", "160"].map((id) => bad(id))).toEqual([false, false, false]);
  });

  it("stays exact while the record is small", () => {
    expect(withRejected(["started"], ["12", "13"], ["10", "11", "12", "13"])).toEqual(["started", FORMAT, "rejected:12", "rejected:13"]);
  });

  it("over 90 keys the rejected ids become one range that leaves out an open comment before it", () => {
    const out = withRejected(["started", "needs_info-0"], range(12, 160).map(String), ["10", "11", ...range(12, 160).map(String)]);
    expect(out).toEqual(["started", "needs_info-0", FORMAT, "rejected:range-12-160"]);
    const r = rejectedOf(out);
    expect([r("11"), r("12"), r("160"), r("161")]).toEqual([false, true, true, false]);
  });

  it("an open comment inside the span splits the range; a lone id stays an exact key", () => {
    const rejected = range(100, 200).filter((n) => n !== 150 && n !== 151 && n !== 190).map(String);
    const out = withRejected(["started"], rejected, range(100, 200).map(String));
    expect(out.filter((k) => k.startsWith("rejected:") && k !== FORMAT).sort((a, b) => a.localeCompare(b))).toEqual(["rejected:range-100-149", "rejected:range-152-189", "rejected:range-191-200"]);
    const r = rejectedOf(out);
    expect(["149", "150", "151", "152", "190", "191"].map((id) => r(id))).toEqual([true, false, false, true, false, true]);
    const lone = withRejected(["started"], range(100, 200).filter((n) => n !== 150 && n !== 152).map(String), range(100, 200).map(String));
    expect(lone).toContain("rejected:151");
  });

  it("ids that no comment of the ticket separates are joined even when they are far apart", () => {
    const sparse = range(0, 120).map((i) => String(1000 + 7 * i));
    const out = withRejected(["started"], sparse, ["10", ...sparse]);
    expect(out).toEqual(["started", FORMAT, `rejected:range-1000-${1000 + 7 * 120}`]);
  });

  it("an upto mark covers the lower ranges, and running it again with no new id changes nothing", () => {
    const base = ["started", FORMAT, "rejected:upto-50", ...range(20, 120).map((n) => `rejected:${n}`)];
    const open = ["10", ...range(20, 120).map(String), "130"];
    const out = withRejected(base, ["130"], open);
    expect(out).toContain("rejected:upto-50");
    expect(out).toContain("rejected:range-51-130");
    expect(out.some((k) => /^rejected:\d+$/.test(k))).toBe(false);
    expect(withRejected(out, ["130"], open)).toEqual(out);
    expect(withRejected(out, [], [])).toEqual(out);
  });

  it("when even the ranges do not fit the post log refuses them and keeps the old keys", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.replace("r1", ["started"])).toBe(true);
    const ids = range(0, 99).map((i) => String(100 + 2 * i));
    const open = range(0, 199).map((i) => String(100 + i)); // every second comment stays open
    const out = withRejected(["started"], ids, open);
    expect(out.length).toBeGreaterThan(JIRA_POST_LOG_KEYS);
    expect(log.replace("r1", out)).toBe(false);
    expect(log.keys("r1")).toEqual(["started"]);
  });

  it("the post log does not fold a record with the format key into a mark: it returns it unchanged", () => {
    const input = ["started", "needs_info-0", FORMAT, ...range(1, 120).map((n) => `rejected:${n}`)];
    expect(compactKeys(input, 100)).toEqual(input);
    const log = new JiraPostLog(join(dir, "posts.json"));
    expect(log.replace("r1", input)).toBe(false);
    expect(compactKeys(["a", "rejected:11", "rejected:12", "rejected:13"], 3)).toEqual(["a", "rejected:13", "rejected:upto-13"]);
  });

  it("a range key fits what every older reader accepts: at most 120 characters, and the run at most 100 keys", () => {
    const big = "9".repeat(40);
    const key = `rejected:range-${big}-${big}`;
    expect(key.length).toBeLessThanOrEqual(96);
    const log = new JiraPostLog(join(dir, "posts.json"));
    expect(log.replace("r1", ["started", FORMAT, key])).toBe(true);
    expect(new JiraPostLog(join(dir, "posts.json")).keys("r1")).toEqual(["started", FORMAT, key]);
  });
});

describe("the async live log functions", () => {
  const line = "· Jira: a note (comment 11)";
  const put = (text: string) => writeFileSync(join(dir, "live.log"), text);
  it("liveLogTailAsync gives what liveLogTail gives: missing, empty, ended and partial", async () => {
    expect(await liveLogTailAsync(dir)).toEqual(liveLogTail(dir));
    for (const text of ["", "ab\n", "ab"]) {
      put(text);
      expect(await liveLogTailAsync(dir)).toEqual(liveLogTail(dir));
    }
  });
  it("liveLogSearchLineAsync gives what liveLogSearchLine gives: missing, found, a chunk edge, past the end, a small window", async () => {
    expect(await liveLogSearchLineAsync(dir, 0, line)).toEqual(liveLogSearchLine(dir, 0, line));
    const pad = "x".repeat(300) + "\n";
    put(`ab\n${pad}${line}\n`);
    for (const [from, max] of [[0, 100_000], [0, 320], [3, 100], [pad.length + 3, 320], [100_000, 320], [0, 1]] as const) {
      expect(await liveLogSearchLineAsync(dir, from, line, max)).toEqual(liveLogSearchLine(dir, from, line, max));
    }
    put(`partial ${line}`);
    expect(await liveLogSearchLineAsync(dir, 0, line)).toEqual(liveLogSearchLine(dir, 0, line));
  });
  it("appendLiveLogCheckedAsync adds a line, and rejects when the folder is missing", async () => {
    await appendLiveLogCheckedAsync(dir, "one");
    await appendLiveLogCheckedAsync(dir, "two");
    expect(readFileSync(join(dir, "live.log"), "utf8")).toBe("one\ntwo\n");
    await expect(appendLiveLogCheckedAsync(join(dir, "missing"), "x")).rejects.toThrow();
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
