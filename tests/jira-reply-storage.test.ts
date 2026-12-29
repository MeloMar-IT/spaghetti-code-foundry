import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JIRA_POST_LOG_KEYS, JiraPostLog, WORK_POST_LOG_KEYS } from "../src/queue/jira-post-log.js";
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
    expect(log.keys("r1")).toEqual(["started", "needs_info-0", "rejected:219"]);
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
  it("reads several numeric keys as one watermark", () => {
    const rejected = rejectedOf(["rejected:11", "rejected:15", "started"]);
    expect(["11", "13", "15"].map((id) => rejected(id))).toEqual([true, true, true]);
    expect(rejected("16")).toBe(false);
  });

  it("keeps a non-numeric id on its own key", () => {
    const rejected = rejectedOf(["rejected:abc", "abc"]);
    expect(rejected("abc")).toBe(true);
    expect(rejected("abd")).toBe(false);
    expect(rejected("5")).toBe(false);
  });

  it("folds the numeric keys into one and keeps the others", () => {
    expect(withRejected(["started", "rejected:11", "rejected:15", "plan-1"], ["20", "x"])).toEqual(["started", "plan-1", "rejected:20", "rejected:x"]);
    expect(withRejected(["rejected:30"], ["20"])).toEqual(["rejected:30"]);
  });

  it("an old log with three numeric keys reopens and is read as one watermark; the next write folds it", () => {
    const file = join(dir, "posts.json");
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started", "rejected:11", "rejected:12", "rejected:13"] } }));
    const log = new JiraPostLog(file);
    expect(rejectedOf(log.keys("r1"))("12")).toBe(true);
    expect(log.replace("r1", withRejected(log.keys("r1"), ["14"]))).toBe(true);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["started", "rejected:14"]);
  });
});

describe("a legacy log with a full run", () => {
  it("compacts the watermark keys of a 100-key file on read, so a new ignored key still fits", () => {
    const file = join(dir, "posts.json");
    const legacy = ["started", "needs_info-0", ...Array.from({ length: 98 }, (_, i) => `rejected:${11 + i}`)];
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: legacy } }));
    const log = new JiraPostLog(file);
    expect(log.problem).toBeUndefined();
    expect(log.add("r1", "ignored:200")).toBe(true);
    expect(new JiraPostLog(file).keys("r1").sort()).toEqual(["ignored:200", "needs_info-0", "rejected:108", "started"]);
  });
});
