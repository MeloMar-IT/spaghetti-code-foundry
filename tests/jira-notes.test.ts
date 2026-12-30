import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendLiveLogChecked, liveLogFindLine, liveLogTail } from "../src/engine/state.js";
import { finishPending, lineStartOf, noteIgnored, type NoteLog } from "../src/queue/jira-notes.js";
import { JiraPostLog } from "../src/queue/jira-post-log.js";
import { ignoredLine, noteKey, pendingNotes } from "../src/queue/jira-replies.js";
import type { WorkComment } from "../src/work-sources/contract.js";

// the real live log file, the real post log file: only the failures are made up
let dir: string;
let file: string;
let acts: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jira-notes-"));
  file = join(dir, "posts.json");
  acts = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const logPath = () => join(dir, "live.log");
const text = () => readFileSync(logPath(), "utf8");
const line = ignoredLine("unmapped", "11");
const noteLog = (over: Partial<NoteLog> = {}): NoteLog => ({
  liveLog: (_id, l) => appendLiveLogChecked(dir, l),
  logTail: () => liveLogTail(dir),
  findLogLine: (_id, from, l) => liveLogFindLine(dir, from, l),
  ...over,
});
const deps = (posts: JiraPostLog) => ({ posts, actOnce: (m: string) => void acts.push(m) });
const planted = (offset: number): JiraPostLog => {
  const posts = new JiraPostLog(file);
  expect(posts.replace("r1", ["started", "ignored:11", noteKey("11", "unmapped", offset)])).toBe(true);
  return posts;
};
const count = (s: string, part: string) => s.split(part).length - 1;

describe("lineStartOf", () => {
  it("is the end of the log, or one byte further when the last line has no newline", () => {
    expect(lineStartOf({ size: 10, endsWithNewline: true })).toBe(10);
    expect(lineStartOf({ size: 10, endsWithNewline: false })).toBe(11);
  });
});

describe("finishPending against real files", () => {
  it("a partial write, then a working write: one whole line on its own line, the fragment ended, the record cleared", () => {
    const posts = planted(0);
    const fragment = line.slice(0, 10);
    let first = true;
    const log = noteLog({
      liveLog: (_id, l) => {
        if (first) {
          first = false;
          appendFileSync(logPath(), fragment);
          throw new Error("disk full");
        }
        appendLiveLogChecked(dir, l);
      },
    });
    expect(finishPending(deps(posts), log, "r1")).toBe(false);
    expect(acts).toHaveLength(1);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(finishPending(deps(posts), log, "r1")).toBe(true);
    expect(text()).toBe(`${fragment}\n${line}\n`);
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
    expect(pendingNotes(new JiraPostLog(file).keys("r1"))).toEqual([]);
  });

  it("a fragment that the run's own output ends gives one whole line on its own line", () => {
    const posts = planted(0);
    writeFileSync(logPath(), `${line.slice(0, 10)}run output\n`);
    expect(finishPending(deps(posts), noteLog(), "r1")).toBe(true);
    expect(count(text(), line)).toBe(1);
    expect(text().endsWith(`\n${line}\n`)).toBe(true);
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
  });

  it("a failed write, run output, a recovery whose clear fails, and a restart: the record names the new place first, and no second line", () => {
    const posts = planted(0);
    let failFirst = true;
    const log = noteLog({
      liveLog: (id, l) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("disk full");
        }
        // the record must already name the place where the line will start
        expect(pendingNotes(posts.keys(id)).map((p) => p.offset)).toEqual([liveLogTail(dir).size]);
        appendLiveLogChecked(dir, l);
      },
    });
    expect(finishPending(deps(posts), log, "r1")).toBe(false);
    for (const n of [1, 2, 3]) appendLiveLogChecked(dir, `run line ${n}`);
    const real = posts.replace.bind(posts);
    let calls = 0;
    vi.spyOn(posts, "replace").mockImplementation((id, keys) => (++calls === 1 ? real(id, keys) : false));
    expect(finishPending(deps(posts), log, "r1")).toBe(false);
    expect(count(text(), line)).toBe(1);
    expect(acts.some((a) => a.includes("could not be cleared"))).toBe(true);
    // a restart: a new post log over the same file
    const again = new JiraPostLog(file);
    expect(pendingNotes(again.keys("r1"))).toHaveLength(1);
    expect(finishPending(deps(again), noteLog(), "r1")).toBe(true);
    expect(count(text(), line)).toBe(1);
    expect(pendingNotes(new JiraPostLog(file).keys("r1"))).toEqual([]);
  });

  it("when the record cannot be moved, nothing is written to the live log", () => {
    const posts = planted(0);
    writeFileSync(logPath(), "ab"); // a partial last line: the new place differs from the record
    vi.spyOn(posts, "replace").mockReturnValue(false);
    expect(finishPending(deps(posts), noteLog(), "r1")).toBe(false);
    expect(text()).toBe("ab");
    expect(acts).toHaveLength(1);
  });

  it("a write that reports success but is not in the log keeps the record, and the next pass writes the line once", () => {
    const posts = planted(0);
    expect(finishPending(deps(posts), noteLog({ liveLog: () => undefined }), "r1")).toBe(false);
    expect(acts).toHaveLength(1);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(finishPending(deps(posts), noteLog(), "r1")).toBe(true);
    expect(text()).toBe(`${line}\n`);
  });

  it("a line already at its place is not written again; the record is cleared", () => {
    writeFileSync(logPath(), `x\n${line}\n`);
    const posts = planted(2);
    const liveLog = vi.fn();
    expect(finishPending(deps(posts), noteLog({ liveLog }), "r1")).toBe(true);
    expect(liveLog).not.toHaveBeenCalled();
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
  });

  it("a note embedded behind an unended prefix is not taken as the line", () => {
    writeFileSync(logPath(), `prefix${line}\n`);
    const posts = planted("prefix".length);
    expect(finishPending(deps(posts), noteLog(), "r1")).toBe(true);
    expect(text()).toBe(`prefix${line}\n${line}\n`);
  });
});

describe("noteIgnored", () => {
  const comment: WorkComment = { id: "11", author: "x", body: "never written", createdAt: "2026-01-02T10:00:00.000Z", mine: false };

  it("on a log that ends in a partial line, records the place after the newline and starts the note on its own line", () => {
    writeFileSync(logPath(), "abc");
    const posts = new JiraPostLog(file);
    const failing = noteLog({ liveLog: () => { throw new Error("disk full"); } });
    expect(noteIgnored(deps(posts), failing, "r1", [{ comment, kind: "unmapped" }])).toBe(false);
    expect(posts.keys("r1")).toContain("note:11:unmapped:4");
    expect(noteIgnored(deps(posts), noteLog(), "r1", [{ comment, kind: "unmapped" }])).toBe(true);
    expect(text()).toBe(`abc\n${line}\n`);
    expect(text()).not.toContain("never written");
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
  });
});
