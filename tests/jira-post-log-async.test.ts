import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendLiveLogCheckedAsync, liveLogSearchLineAsync, liveLogTailAsync } from "../src/engine/state.js";
import { noteBudget, noteIgnored, noteLock, type NoteDeps, type NoteLog } from "../src/queue/jira-notes.js";
import { JiraPostLog, nodePostLogFiles, type PostLogFiles } from "../src/queue/jira-post-log.js";
import { ignoredLine } from "../src/queue/jira-replies.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "post-log-async-"));
  file = join(dir, "posts.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Storage whose writeFile waits at a gate (`release()` lets every held write go on) and can be made to fail. */
function heldFiles(): { files: PostLogFiles; held: () => Promise<void>; release: () => void; failNext: () => void } {
  let open = false;
  let fail = false;
  let waiting: Array<() => void> = [];
  let arrived: (() => void) | undefined;
  const files: PostLogFiles = {
    ...nodePostLogFiles,
    writeFile: async (f, t) => {
      if (!open) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          arrived?.();
        });
      }
      if (fail) {
        fail = false;
        throw new Error("disk full");
      }
      await nodePostLogFiles.writeFile(f, t);
    },
  };
  return {
    files,
    held: () => (waiting.length > 0 ? Promise.resolve() : new Promise<void>((resolve) => { arrived = resolve; })),
    release: () => {
      open = true;
      const w = waiting;
      waiting = [];
      for (const go of w) go();
    },
    failNext: () => {
      fail = true;
    },
  };
}
const open = (files?: PostLogFiles) => new JiraPostLog(file, "Jira post log", false, files);

describe("JiraPostLog.replaceAsync", () => {
  it("saves, and a reopened log reads the keys", async () => {
    const log = open();
    expect(await log.replaceAsync("r1", ["a", "b"])).toBe("saved");
    expect(new JiraPostLog(file).keys("r1")).toEqual(["a", "b"]);
  });

  it("refuses keys that do not fit and changes nothing", async () => {
    const log = open();
    expect(log.add("r1", "a")).toBe(true);
    const keys = Array.from({ length: 101 }, (_, i) => `k${i}`);
    expect(await log.replaceAsync("r1", keys)).toBe("refused");
    expect(log.keys("r1")).toEqual(["a"]);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["a"]);
  });

  it("a failed write keeps the old file, rolls memory back and leaves no temporary file", async () => {
    const h = heldFiles();
    const log = open(h.files);
    h.release();
    expect(await log.replaceAsync("r1", ["a"])).toBe("saved");
    h.failNext();
    expect(await log.replaceAsync("r1", ["a", "b"])).toBe("failed");
    expect(log.keys("r1")).toEqual(["a"]);
    expect(log.problem).toContain("cannot be written");
    expect(new JiraPostLog(file).keys("r1")).toEqual(["a"]);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("a sync add during a held write is refused: nothing is acknowledged or changed, and the file holds only the async change", async () => {
    const h = heldFiles();
    const log = open(h.files);
    const pending = log.replaceAsync("r1", ["a"]);
    await h.held();
    expect(log.add("r2", "x")).toBe(false);
    expect(log.keys("r2")).toEqual([]);
    expect(existsSync(file)).toBe(false);
    h.release();
    expect(await pending).toBe("saved");
    const again = new JiraPostLog(file);
    expect(again.keys("r1")).toEqual(["a"]);
    expect(again.keys("r2")).toEqual([]);
  });

  it("a restart during a held write that then fails: the refused sync change was never acknowledged, and the file has no trace of it", async () => {
    const h = heldFiles();
    const log = open(h.files);
    const pending = log.replaceAsync("r1", ["a"]);
    await h.held();
    expect(log.replace("r1", ["a", "b"])).toBe(false);
    expect(log.keys("r1")).toEqual(["a"]);
    h.failNext();
    h.release();
    expect(await pending).toBe("failed");
    expect(log.keys("r1")).toEqual([]);
    expect(new JiraPostLog(file).keys("r1")).toEqual([]);
  });

  it("a replaced watcher shares the pending write: both sets of records survive, and the replaced log cannot write", async () => {
    const h = heldFiles();
    const old = open(h.files);
    const first = old.replaceAsync("r1", ["a"]);
    await h.held();
    const replacement = open(); // the watcher is reconfigured while the write is held
    const second = replacement.replaceAsync("r2", ["x"]);
    h.release();
    expect(await first).toBe("saved");
    expect(await second).toBe("saved");
    expect(new JiraPostLog(file).keys("r1")).toEqual(["a"]);
    expect(new JiraPostLog(file).keys("r2")).toEqual(["x"]);
    // once the replacement has written, the replaced log is retired: it refuses its own changes
    expect(await old.replaceAsync("r3", ["stale"])).toBe("failed");
    expect(old.add("r3", "stale")).toBe(false);
    expect(new JiraPostLog(file).keys("r3")).toEqual([]);
  });

  it("a later async change whose write fails leaves the earlier acknowledged keys on disk and in memory", async () => {
    const h = heldFiles();
    const log = open(h.files);
    h.release();
    expect(await log.replaceAsync("r1", ["a", "b"])).toBe("saved");
    h.failNext();
    expect(await log.replaceAsync("r1", ["a", "b", "c"])).toBe("failed");
    expect(log.keys("r1")).toEqual(["a", "b"]);
    expect(new JiraPostLog(file).keys("r1")).toEqual(["a", "b"]);
    expect(log.problem).toContain("cannot be written");
    // the next log of the file takes over (the old one is replaced by it): it writes on
    const next = new JiraPostLog(file);
    expect(await next.replaceAsync("r2", ["x"])).toBe("saved");
    expect(new JiraPostLog(file).keys("r2")).toEqual(["x"]);
  });

  it("a write that fails to a fresh log leaves the run without keys", async () => {
    const h = heldFiles();
    const log = open(h.files);
    h.failNext();
    h.release(); // storage is open: the write goes on and fails
    expect(await log.replaceAsync("r1", ["a"])).toBe("failed");
    expect(log.keys("r1")).toEqual([]);
    expect(new JiraPostLog(file).keys("r1")).toEqual([]);
  });

  it("a strict log writes through the sync path", async () => {
    const log = new JiraPostLog(file, "work source post log", true);
    expect(await log.replaceAsync("r1", ["a"])).toBe("saved");
    expect(new JiraPostLog(file, "work source post log", true).keys("r1")).toEqual(["a"]);
  });
});

describe("note delivery on slow storage", () => {
  const noteLog = (): NoteLog => ({
    liveLog: (_id, l) => appendLiveLogCheckedAsync(dir, l),
    logTail: () => liveLogTailAsync(dir),
    searchLogLine: (_id, from, l, max) => liveLogSearchLineAsync(dir, from, l, max),
  });
  const comment = { id: "11", author: "x", body: "never written", createdAt: "2026-01-02T10:00:00.000Z", mine: false };

  it("a held record write lets the event loop run and the check be given up; nothing is reported or written, and the next check writes the line once", async () => {
    const h = heldFiles();
    const posts = open(h.files);
    let alive = true;
    const acts: string[] = [];
    const d: NoteDeps = { posts, actOnce: (m) => void acts.push(m), alive: () => alive, now: () => 0, lock: noteLock() };
    const result = noteIgnored(d, noteLog(), "r1", [{ comment, kind: "unmapped" }], noteBudget());
    await h.held();
    // the event loop is free while the write is held: a timer runs and gives the check up (the watcher timeout)
    await new Promise<void>((resolve) => setImmediate(resolve));
    alive = false;
    h.release();
    expect(await result).toBe("later");
    expect(acts).toEqual([]);
    expect(existsSync(join(dir, "live.log"))).toBe(false);
    expect(new JiraPostLog(file).keys("r1").some((k) => k.startsWith("note:11:"))).toBe(true);
    const next: NoteDeps = { posts: new JiraPostLog(file), actOnce: () => undefined, alive: () => true, now: () => 0, lock: noteLock() };
    expect(await noteIgnored(next, noteLog(), "r1", [{ comment, kind: "unmapped" }], noteBudget())).toBe("done");
    const text = readFileSync(join(dir, "live.log"), "utf8");
    expect(text.split(ignoredLine("unmapped", "11")).length - 1).toBe(1);
  });
});
