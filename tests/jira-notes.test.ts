import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendLiveLogCheckedAsync, liveLogSearchLineAsync, liveLogTailAsync } from "../src/engine/state.js";
import { drainNotes, finishPending, lineStartOf, noteBudget, noteIgnored, noteLock, type NoteBudget, type NoteDeps, type NoteLog } from "../src/queue/jira-notes.js";
import { JiraPostLog } from "../src/queue/jira-post-log.js";
import { ignoredLine, noteKey, pendingNotes } from "../src/queue/jira-replies.js";
import type { WorkComment } from "../src/work-sources/contract.js";

// the real live log file, the real post log file: only the failures are made up
let dir: string;
let file: string;
let acts: string[];
let appenders: Appender[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jira-notes-"));
  file = join(dir, "posts.json");
  acts = [];
  appenders = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(appenders.map((a) => a.stop()));
  rmSync(dir, { recursive: true, force: true });
});

const logPath = () => join(dir, "live.log");
const text = () => readFileSync(logPath(), "utf8");
const line = ignoredLine("unmapped", "11");
const noteLog = (over: Partial<NoteLog> = {}): NoteLog => ({
  liveLog: (_id, l) => appendLiveLogCheckedAsync(dir, l),
  logTail: () => liveLogTailAsync(dir),
  searchLogLine: (_id, from, l, max) => liveLogSearchLineAsync(dir, from, l, max),
  ...over,
});
const deps = (posts: JiraPostLog, over: Partial<NoteDeps> = {}): NoteDeps => ({ posts, actOnce: (m: string) => void acts.push(m), alive: () => true, now: () => 0, lock: noteLock(), ...over });
const budget = (over: Partial<NoteBudget> = {}): NoteBudget => ({ ...noteBudget(), ...over });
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
  it("a partial write, then a working write: one whole line on its own line, the fragment ended, the record cleared", async () => {
    const posts = planted(0);
    const fragment = line.slice(0, 10);
    let first = true;
    const log = noteLog({
      liveLog: async (_id, l) => {
        if (first) {
          first = false;
          appendFileSync(logPath(), fragment);
          throw new Error("disk full");
        }
        await appendLiveLogCheckedAsync(dir, l);
      },
    });
    expect(await finishPending(deps(posts), log, "r1", budget())).toBe("failed");
    expect(acts).toHaveLength(1);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(await finishPending(deps(posts), log, "r1", budget())).toBe("done");
    expect(text()).toBe(`${fragment}\n${line}\n`);
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
    expect(pendingNotes(new JiraPostLog(file).keys("r1"))).toEqual([]);
  });

  it("a fragment that the run's own output ends gives one whole line on its own line", async () => {
    const posts = planted(0);
    writeFileSync(logPath(), `${line.slice(0, 10)}run output\n`);
    expect(await finishPending(deps(posts), noteLog(), "r1", budget())).toBe("done");
    expect(count(text(), line)).toBe(1);
    expect(text().endsWith(`\n${line}\n`)).toBe(true);
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
  });

  it("a failed write, run output, a recovery whose clear fails, and a restart: the record names the new place first, and no second line", async () => {
    const posts = planted(0);
    let failFirst = true;
    const log = noteLog({
      liveLog: async (id, l) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("disk full");
        }
        // the record must already name the place where the line will start
        expect(pendingNotes(posts.keys(id)).map((p) => p.offset)).toEqual([(await liveLogTailAsync(dir)).size]);
        await appendLiveLogCheckedAsync(dir, l);
      },
    });
    expect(await finishPending(deps(posts), log, "r1", budget())).toBe("failed");
    for (const n of [1, 2, 3]) appendFileSync(logPath(), `run line ${n}\n`);
    const real = posts.replaceAsync.bind(posts);
    let calls = 0;
    vi.spyOn(posts, "replaceAsync").mockImplementation(async (id, keys) => (++calls === 1 ? real(id, keys) : "failed"));
    expect(await finishPending(deps(posts), log, "r1", budget())).toBe("failed");
    expect(count(text(), line)).toBe(1);
    expect(acts.some((a) => a.includes("could not be cleared"))).toBe(true);
    // a restart: a new post log over the same file
    const again = new JiraPostLog(file);
    expect(pendingNotes(again.keys("r1"))).toHaveLength(1);
    expect(await finishPending(deps(again), noteLog(), "r1", budget())).toBe("done");
    expect(count(text(), line)).toBe(1);
    expect(pendingNotes(new JiraPostLog(file).keys("r1"))).toEqual([]);
  });

  it("when the record cannot be moved, nothing is written to the live log", async () => {
    const posts = planted(0);
    writeFileSync(logPath(), "ab"); // a partial last line: the new place differs from the record
    vi.spyOn(posts, "replaceAsync").mockResolvedValue("failed");
    expect(await finishPending(deps(posts), noteLog(), "r1", budget())).toBe("failed");
    expect(text()).toBe("ab");
    expect(acts).toHaveLength(1);
  });

  it("a write that reports success but is not in the log keeps the record, and the next pass writes the line once", async () => {
    const posts = planted(0);
    expect(await finishPending(deps(posts), noteLog({ liveLog: async () => undefined }), "r1", budget())).toBe("failed");
    expect(acts).toHaveLength(1);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(await finishPending(deps(posts), noteLog(), "r1", budget())).toBe("done");
    expect(text()).toBe(`${line}\n`);
  });

  it("a line already at its place is not written again; the record is cleared", async () => {
    writeFileSync(logPath(), `x\n${line}\n`);
    const posts = planted(2);
    const liveLog = vi.fn(async () => undefined);
    expect(await finishPending(deps(posts), noteLog({ liveLog }), "r1", budget())).toBe("done");
    expect(liveLog).not.toHaveBeenCalled();
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
  });

  it("a note embedded behind an unended prefix is not taken as the line", async () => {
    writeFileSync(logPath(), `prefix${line}\n`);
    const posts = planted("prefix".length);
    expect(await finishPending(deps(posts), noteLog(), "r1", budget())).toBe("done");
    expect(text()).toBe(`prefix${line}\n${line}\n`);
  });
});

/** The competing writer function: 710 lines of 100 bytes, 70 KB of other output. */
const CHILD = `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  if (l !== "go") return;
  fs.appendFileSync(process.argv[1], ("o".repeat(99) + "\\n").repeat(710));
  process.stdout.write("done\\n");
});
`;
/** A child that ends without ever saying `done`. */
const SILENT_CHILD = `process.stdin.resume(); process.stdin.on("data", () => process.exit(0));`;

/**
 * A real competing writer: a child node process, coordinated over stdin and stdout. On `go` it appends 70 KB of other output to the
 * run's live log and says `done`. Every wait has a deadline and ends when the child exits or closes its output; `stop` ends the child.
 */
class Appender {
  private readonly lines: Interface;
  private closed = false;
  private constructor(private readonly child: ChildProcess) {
    this.lines = createInterface({ input: child.stdout! });
    this.lines.on("close", () => {
      this.closed = true;
    });
    child.stdin!.on("error", () => undefined); // a child that is gone is reported by `go` (exit and close), not by a broken pipe
    child.on("error", () => {
      this.closed = true;
    });
  }

  static start(script: string, path: string, timeoutMs = 20_000): Appender {
    const child = spawn(process.execPath, ["-e", script, path], { timeout: timeoutMs, stdio: ["pipe", "pipe", "ignore"] });
    const a = new Appender(child);
    appenders.push(a);
    return a;
  }

  /** Asks the child to append and waits for `done`. Rejects when the child exits, closes its output or says nothing in time. */
  go(waitMs = 10_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed || this.child.exitCode !== null) {
        reject(new Error("the competing writer is gone"));
        return;
      }
      const finish = (err?: Error) => {
        clearTimeout(timer);
        this.lines.off("line", onLine);
        this.lines.off("close", onClose);
        this.child.off("exit", onClose);
        if (err) reject(err);
        else resolve();
      };
      const onLine = (l: string) => {
        if (l === "done") finish();
      };
      const onClose = () => finish(new Error("the competing writer ended without saying done"));
      const timer = setTimeout(() => finish(new Error("the competing writer did not answer in time")), waitMs);
      this.lines.on("line", onLine);
      this.lines.on("close", onClose);
      this.child.on("exit", onClose);
      this.child.stdin!.write("go\n");
    });
  }

  /** Ends the child and waits until it is gone (bounded). */
  async stop(): Promise<void> {
    this.lines.close();
    this.child.stdin!.end();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill("SIGKILL");
    await Promise.race([once(this.child, "exit"), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
  }
}

describe("a competing writer between the tail look-up and the write (a real child process)", () => {
  it("the note is found behind 70 KiB of other output: exactly one whole line, the record cleared, nothing reported", async () => {
    const posts = planted(0);
    const writer = Appender.start(CHILD, logPath());
    const log = noteLog({
      logTail: async () => {
        const tail = await liveLogTailAsync(dir);
        await writer.go(); // the other process appends after the tail look-up and before the note
        return tail;
      },
    });
    expect(await finishPending(deps(posts), log, "r1", budget())).toBe("done");
    expect(text().split("\n").filter((l) => l === line)).toHaveLength(1);
    expect(count(text(), line)).toBe(1);
    expect(text().endsWith(`${line}\n`)).toBe(true);
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
    expect(acts).toEqual([]);
  });

  it("a crash after the record, more output, and a restart: still exactly one line", async () => {
    const posts = planted(0);
    const writer = Appender.start(CHILD, logPath());
    const crashing = noteLog({
      logTail: async () => {
        const tail = await liveLogTailAsync(dir);
        await writer.go();
        return tail;
      },
      liveLog: async () => {
        throw new Error("crash");
      },
    });
    expect(await finishPending(deps(posts), crashing, "r1", budget())).toBe("failed");
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(count(text(), line)).toBe(0);
    await writer.go(); // more output while the server is down
    const restarted = new JiraPostLog(file);
    const again = noteLog({
      logTail: async () => {
        const tail = await liveLogTailAsync(dir);
        await writer.go();
        return tail;
      },
    });
    expect(await finishPending(deps(restarted), again, "r1", budget())).toBe("done");
    expect(count(text(), line)).toBe(1);
    expect(text().split("\n").filter((l) => l === line)).toHaveLength(1);
    expect(pendingNotes(new JiraPostLog(file).keys("r1"))).toEqual([]);
  });

  it("a writer that exits without saying done ends the wait with an error, and is cleaned up", async () => {
    const writer = Appender.start(SILENT_CHILD, logPath());
    await expect(writer.go(5000)).rejects.toThrow(/without saying done|gone/);
    await expect(writer.go(1000)).rejects.toThrow(/gone|without saying done/);
  });
});

describe("the budget", () => {
  it("with a 64 KiB budget the search goes on at the next call, also after a restart, and the line is never written twice", async () => {
    writeFileSync(logPath(), `${"o".repeat(99)}\n`.repeat(2000));
    const posts = planted(0);
    const liveLog = vi.fn(async () => undefined);
    expect(await finishPending(deps(posts), noteLog({ liveLog }), "r1", budget({ notes: 5, bytes: 65_536 }))).toBe("later");
    expect(acts).toEqual([]); // running out of budget is silent
    expect(pendingNotes(posts.keys("r1"))[0]!.offset).toBeGreaterThan(60_000);
    expect(liveLog).not.toHaveBeenCalled();
    const restarted = new JiraPostLog(file);
    expect(await finishPending(deps(restarted), noteLog(), "r1", budget())).toBe("done");
    expect(text().endsWith(`${line}\n`)).toBe(true);
    expect(count(text(), line)).toBe(1);
    expect(pendingNotes(new JiraPostLog(file).keys("r1"))).toEqual([]);
  });

  it("a budget that is used up changes nothing", async () => {
    const posts = planted(0);
    const before = posts.keys("r1");
    expect(await finishPending(deps(posts), noteLog(), "r1", budget({ notes: 0, bytes: 1_000_000 }))).toBe("later");
    expect(await finishPending(deps(posts), noteLog(), "r1", budget({ notes: 5, bytes: 0 }))).toBe("later");
    expect(posts.keys("r1")).toEqual(before);
    expect(existsSync(logPath())).toBe(false);
  });

  it("an allowance too small for one search is kept: nothing is recorded or written", async () => {
    const posts = planted(0);
    expect(await finishPending(deps(posts), noteLog(), "r1", budget({ notes: 5, bytes: 10 }))).toBe("later");
    expect(pendingNotes(posts.keys("r1"))[0]!.offset).toBe(0);
  });
});

describe("cancellation and the note lock", () => {
  it("a search held on slow storage lets the timer run; once it is released nothing is written and the record stays", async () => {
    const posts = planted(0);
    let alive = true;
    let timerRan = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const liveLog = vi.fn(async () => undefined);
    const logTail = vi.fn(async () => ({ size: 0, endsWithNewline: true }));
    const log = noteLog({
      liveLog,
      logTail,
      searchLogLine: async (_id, from, l, max) => {
        // the stand-in for the watcher's timeout: a callback of the event loop that gives the check up while the storage is slow
        setImmediate(() => {
          timerRan = true;
          alive = false;
          release();
        });
        await gate;
        return liveLogSearchLineAsync(dir, from, l, max);
      },
    });
    expect(await finishPending(deps(posts, { alive: () => alive }), log, "r1", budget())).toBe("later");
    expect(timerRan).toBe(true);
    expect(liveLog).not.toHaveBeenCalled();
    expect(logTail).not.toHaveBeenCalled();
    expect(existsSync(logPath())).toBe(false);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(acts).toEqual([]);
  });

  it("a check that is given up after the record moved writes no line; the record names the place and the next check writes it once", async () => {
    writeFileSync(logPath(), "ab");
    const posts = planted(0);
    let alive = true;
    const real = posts.replaceAsync.bind(posts);
    vi.spyOn(posts, "replaceAsync").mockImplementation(async (id, keys) => {
      const ok = await real(id, keys);
      alive = false; // given up right after the record was moved
      return ok;
    });
    expect(await finishPending(deps(posts, { alive: () => alive }), noteLog(), "r1", budget())).toBe("later");
    expect(text()).toBe("ab");
    expect(pendingNotes(posts.keys("r1")).map((p) => p.offset)).toEqual([3]);
    vi.restoreAllMocks();
    expect(await finishPending(deps(posts), noteLog(), "r1", budget())).toBe("done");
    expect(text()).toBe(`ab\n${line}\n`);
  });

  it("a storage failure after the check was given up is not reported and keeps the record", async () => {
    const posts = planted(0);
    let alive = true;
    const log = noteLog({ liveLog: async () => { alive = false; throw new Error("late failure"); } });
    expect(await finishPending(deps(posts, { alive: () => alive }), log, "r1", budget())).toBe("later");
    expect(acts).toEqual([]);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
  });

  it("a note lock that an earlier check holds: the note waits, reported once, and nothing changes", async () => {
    const posts = planted(0);
    const lock = noteLock();
    lock.busy = true;
    expect(await finishPending(deps(posts, { lock }), noteLog(), "r1", budget())).toBe("later");
    expect(acts).toHaveLength(1);
    expect(acts[0]).toContain("notes wait");
    expect(existsSync(logPath())).toBe(false);
    expect(pendingNotes(posts.keys("r1"))).toHaveLength(1);
    expect(lock.busy).toBe(true); // not taken by a unit that did not run
    lock.busy = false;
    expect(await finishPending(deps(posts, { lock }), noteLog(), "r1", budget())).toBe("done");
    expect(lock.busy).toBe(false);
  });
});

describe("drainNotes", () => {
  const plant = (posts: JiraPostLog, runId: string, id: string) => expect(posts.replace(runId, ["started", `ignored:${id}`, noteKey(id, "unmapped", 0)])).toBe(true);
  const pending = (posts: JiraPostLog, id: string) => pendingNotes(posts.keys(id)).length;
  const two = () => {
    const posts = new JiraPostLog(file);
    plant(posts, "r1", "11");
    plant(posts, "r2", "12");
    return posts;
  };

  it("waits one turn of the event loop before the first note", async () => {
    const posts = two();
    let turned = false;
    setImmediate(() => { turned = true; });
    let seen: boolean | undefined;
    const log = noteLog({ liveLog: async (_id, l) => { seen ??= turned; await appendLiveLogCheckedAsync(dir, l); } });
    await drainNotes(deps(posts), log, ["r1", "r2"], { budget: budget(), cursor: {} });
    expect(seen).toBe(true);
    expect([pending(posts, "r1"), pending(posts, "r2")]).toEqual([0, 0]);
  });

  it("stops when the check was given up (the line written is checked at the next check); the next call goes on with the next run", async () => {
    const posts = two();
    let alive = true;
    const log = noteLog({ liveLog: async (_id, l) => { alive = false; await appendLiveLogCheckedAsync(dir, l); } });
    const cursor: { after?: string } = {};
    await drainNotes(deps(posts, { alive: () => alive }), log, ["r1", "r2"], { budget: budget(), cursor });
    expect([pending(posts, "r1"), pending(posts, "r2")]).toEqual([1, 1]);
    expect(count(text(), ignoredLine("unmapped", "12"))).toBe(0);
    expect(cursor.after).toBe("r1");
    await drainNotes(deps(posts), noteLog(), ["r1", "r2"], { budget: budget(), cursor });
    expect([pending(posts, "r1"), pending(posts, "r2")]).toEqual([0, 0]);
    expect(count(text(), ignoredLine("unmapped", "11"))).toBe(1);
    expect(count(text(), ignoredLine("unmapped", "12"))).toBe(1);
  });

  it("stops at its deadline (a fake clock that slow storage advances); the notes it did not reach stay recorded", async () => {
    const posts = two();
    let clock = 0;
    const log = noteLog({ liveLog: async (_id, l) => { clock += 1000; await appendLiveLogCheckedAsync(dir, l); } });
    await drainNotes(deps(posts, { now: () => clock }), log, ["r1", "r2"], { budget: budget({ end: 500 }), cursor: {} });
    expect([pending(posts, "r1"), pending(posts, "r2")]).toEqual([1, 1]);
    expect(count(text(), ignoredLine("unmapped", "12"))).toBe(0);
  });

  it("stops when the budget is used up, silently, and starts after the last run at the next call", async () => {
    const posts = two();
    const cursor: { after?: string } = {};
    await drainNotes(deps(posts), noteLog(), ["r1", "r2"], { budget: budget({ notes: 1 }), cursor });
    expect([pending(posts, "r1"), pending(posts, "r2")]).toEqual([0, 1]);
    expect(acts).toEqual([]);
    await drainNotes(deps(posts), noteLog(), ["r1", "r2"], { budget: budget({ notes: 1 }), cursor });
    expect(pending(posts, "r2")).toBe(0);
  });
});

describe("noteIgnored", () => {
  const comment = (id: string): WorkComment => ({ id, author: "x", body: "never written", createdAt: "2026-01-02T10:00:00.000Z", mine: false });
  const ignored = (...ids: string[]) => ids.map((id) => ({ comment: comment(id), kind: "unmapped" as const }));

  it("with a used-up budget records nothing, leaves the watermark and says later", async () => {
    const posts = new JiraPostLog(file);
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored("11"), budget({ notes: 0, bytes: 1000 }))).toBe("later");
    expect(posts.keys("r1")).toEqual([]);
    expect(acts).toEqual([]);
  });

  it("with bytes left that pay for less than one search records nothing and says later", async () => {
    const posts = new JiraPostLog(file);
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored("11"), budget({ bytes: 10 }))).toBe("later");
    expect(posts.keys("r1")).toEqual([]);
  });

  it("on a log that ends in a partial line, records the place after the newline and starts the note on its own line", async () => {
    writeFileSync(logPath(), "abc");
    const posts = new JiraPostLog(file);
    const failing = noteLog({ liveLog: async () => { throw new Error("disk full"); } });
    // everything is recorded and only the delivery failed: the answer may go ahead
    expect(await noteIgnored(deps(posts), failing, "r1", ignored("11"), budget())).toBe("failed");
    expect(posts.keys("r1")).toContain("note:11:unmapped:4");
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored("11"), budget())).toBe("done");
    expect(text()).toBe(`abc\n${line}\n`);
    expect(text()).not.toContain("never written");
    expect(pendingNotes(posts.keys("r1"))).toEqual([]);
  });

  it("several ignored comments and a failing first delivery: the answer waits, a restart records and writes every note once", async () => {
    const posts = new JiraPostLog(file);
    const failing = noteLog({ liveLog: async () => { throw new Error("disk full"); } });
    expect(await noteIgnored(deps(posts), failing, "r1", ignored("11", "12", "13"), budget())).toBe("later");
    expect(pendingNotes(posts.keys("r1")).map((p) => p.commentId)).toEqual(["11"]); // the other two have no record yet
    const restarted = new JiraPostLog(file);
    expect(await noteIgnored(deps(restarted), noteLog(), "r1", ignored("11", "12", "13"), budget())).toBe("done");
    for (const id of ["11", "12", "13"]) expect(count(text(), ignoredLine("unmapped", id))).toBe(1);
    expect(pendingNotes(restarted.keys("r1"))).toEqual([]);
  });

  it("more ignored comments than one check works on: later until every one has a record", async () => {
    const posts = new JiraPostLog(file);
    const ids = Array.from({ length: 23 }, (_, i) => String(11 + i));
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored(...ids), budget())).toBe("later");
    expect(text().split("\n").filter(Boolean)).toHaveLength(20);
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored(...ids), budget())).toBe("done");
    expect(text().split("\n").filter(Boolean)).toHaveLength(23);
  });

  it("a record write that fails holds the answer; a restart writes the note once", async () => {
    const posts = new JiraPostLog(file);
    vi.spyOn(posts, "replaceAsync").mockResolvedValueOnce("failed");
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored("11"), budget())).toBe("later");
    expect(acts.some((a) => a.includes("the answer waits"))).toBe(true);
    expect(existsSync(logPath())).toBe(false);
    expect(await noteIgnored(deps(new JiraPostLog(file)), noteLog(), "r1", ignored("11"), budget())).toBe("done");
    expect(count(text(), line)).toBe(1);
  });

  it("a record that can never fit does not hold the answer", async () => {
    const posts = new JiraPostLog(file);
    vi.spyOn(posts, "replaceAsync").mockResolvedValueOnce("refused");
    expect(await noteIgnored(deps(posts), noteLog(), "r1", ignored("11"), budget())).toBe("failed");
  });

  it("while an earlier check holds the note lock, ignored comments say later", async () => {
    const posts = new JiraPostLog(file);
    const lock = noteLock();
    lock.busy = true;
    expect(await noteIgnored(deps(posts, { lock }), noteLog(), "r1", ignored("11"), budget())).toBe("later");
    expect(posts.keys("r1")).toEqual([]);
  });
});
