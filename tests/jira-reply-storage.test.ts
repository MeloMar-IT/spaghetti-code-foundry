import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveLogLineAt, liveLogSize } from "../src/engine/state.js";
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
    expect(log.keys("r1")).toEqual(["started", "needs_info-0", "rejected:upto-219"]);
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
  it("reads an exact key as exactly that comment (the meaning older versions give it)", () => {
    const rejected = rejectedOf(["rejected:11", "rejected:15", "started"]);
    expect(["11", "13", "15"].map((id) => rejected(id))).toEqual([true, false, true]);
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
    expect(withRejected(["started", "rejected:11"], ["11", "20", "x"])).toEqual(["started", "rejected:11", "rejected:20", "rejected:x"]);
  });

  it("an old log with three exact keys reopens unchanged and a version-1 reader reads exactly those", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.replace("r1", withRejected(["started"], ["11", "12", "13"]))).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> };
    const v1 = new Set(raw.runs.r1!.filter((k) => k.startsWith("rejected:")).map((k) => k.slice("rejected:".length)));
    expect([...v1]).toEqual(["11", "12", "13"]);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["started", "rejected:11", "rejected:12", "rejected:13"]);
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
    expect(compactKeys(["a", "rejected:11", "rejected:upto-50", "rejected:12"], 3)).toEqual(["a", "rejected:upto-50"]);
  });
});

describe("liveLogLineAt and liveLogSize", () => {
  const line = "· Jira: a note (comment 11)";
  const put = (text: string) => writeFileSync(join(dir, "live.log"), text);
  it("are false and zero for a missing file", () => {
    expect(liveLogSize(dir)).toBe(0);
    expect(liveLogLineAt(dir, 0, line)).toBe(false);
  });
  it("find the line at its offset, and only there", () => {
    put(`ab\n${line}\nother\n`);
    expect(liveLogSize(dir)).toBe(Buffer.byteLength(`ab\n${line}\nother\n`));
    expect(liveLogLineAt(dir, 3, line)).toBe(true);
    expect(liveLogLineAt(dir, 0, line)).toBe(false);
  });
  it("do not match a longer line or a partly written one", () => {
    put(`${line} more\n`);
    expect(liveLogLineAt(dir, 0, line)).toBe(false);
    put(line.slice(0, 12));
    expect(liveLogLineAt(dir, 0, line)).toBe(false);
  });
  it("find a line far into a large log, at its own offset", () => {
    const pad = "x".repeat(200_000) + "\n";
    put(`${pad}${line}\n${"z\n".repeat(100_000)}`);
    expect(liveLogLineAt(dir, pad.length, line)).toBe(true);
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
    expect(new JiraPostLog(file).keys("r1")).toEqual(["started", "needs_info-0", "note:200:unmapped:0", "rejected:upto-108", "ignored:200"]);
  });

  it("add compacts a full run of 99 rejected keys and succeeds", () => {
    const file = join(dir, "posts.json");
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started", ...Array.from({ length: 99 }, (_, i) => `rejected:${11 + i}`)] } }));
    const log = new JiraPostLog(file);
    expect(log.add("r1", "plan-1")).toBe(true);
    expect(log.keys("r1")).toEqual(["started", "plan-1", "rejected:upto-109"]);
  });

  it("refuses one key more on 100 keys that cannot be compacted", () => {
    const file = join(dir, "posts.json");
    const log = new JiraPostLog(file);
    expect(log.replace("r1", keys(100))).toBe(true);
    expect(log.add("r1", "one-more")).toBe(false);
    expect(log.keys("r1")).toHaveLength(100);
  });
});
