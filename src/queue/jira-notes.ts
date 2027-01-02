import { setImmediate as nextTurn } from "node:timers/promises";
import type { WorkComment } from "../work-sources/contract.js";
import { LIVE_LOG_FIND_MAX, type LogLineSearch } from "../engine/state.js";
import { errorLine } from "../errors.js";
import type { JiraPostLog } from "./jira-post-log.js";
import { JIRA_TRACKER, ignoredKey, ignoredLine, noteKey, pendingNotes, unnoted, withoutIgnored, type IgnoredKind, type Tracker } from "./jira-replies.js";

/** What the notes need from a run's live log. Each call rejects when the log cannot be read or written. */
export interface NoteLog {
  /** Writes one line to the run's live log. Rejects when the line was not written. */
  liveLog(runId: string, line: string): Promise<void>;
  /** The size of the run's live log in bytes, and whether it ends in a newline (or is empty). */
  logTail(runId: string): Promise<{ size: number; endsWithNewline: boolean }>;
  /**
   * Looks for this whole line (followed by a newline) from byte `from` on, reading at most about `maxBytes`. A miss says whether the
   * search reached the end of the log, and where to go on when it did not.
   */
  searchLogLine(runId: string, from: number, line: string, maxBytes: number): Promise<LogLineSearch>;
}

/** Only one note is worked on at a time in a watcher (in memory): a check that was given up may still wait for its storage. */
export interface NoteLock {
  busy: boolean;
}
export const noteLock = (): NoteLock => ({ busy: false });

export interface NoteDeps {
  posts: JiraPostLog;
  actOnce(message: string): void;
  /** False when the check was given up. */
  alive(): boolean;
  now(): number;
  lock: NoteLock;
  /** The tracker the notes are for (its name in messages and lines); Jira when missing. */
  tracker?: Tracker;
}

/**
 * What one check may spend on notes: how many it works on, how many bytes of run logs it reads, and the time (`end`, a time of `now()`)
 * after which it writes nothing more. Shared by the drain and the reply phase.
 */
export interface NoteBudget {
  notes: number;
  bytes: number;
  end: number;
}
/** The most notes one check works on, the most log bytes it reads for them, and the time the drain has. */
export const JIRA_NOTES_PER_CHECK = 20;
export const JIRA_NOTE_BYTES_PER_CHECK = 1_048_576;
export const JIRA_NOTE_PHASE_MS = 60_000;

export const noteBudget = (end: number = Number.POSITIVE_INFINITY): NoteBudget => ({ notes: JIRA_NOTES_PER_CHECK, bytes: JIRA_NOTE_BYTES_PER_CHECK, end });

/**
 * "done": nothing is left that has no record. "later": at least one ignored comment has no record yet (the budget, the bytes, the time,
 * the check or the note lock did not allow it, or a record could not be written): the answer waits. "failed": everything is recorded (or a record can
 * never fit), and a delivery failed (reported once).
 */
export type NoteResult = "done" | "later" | "failed";

const failure = (e: unknown) => errorLine(e instanceof Error ? e.message : String(e));
const label = (d: NoteDeps): string => (d.tracker ?? JIRA_TRACKER).label;

/** Where a new line starts: the end of the log, or one byte further when the last line has no newline (a newline ends it first). */
export const lineStartOf = (t: { size: number; endsWithNewline: boolean }): number => t.size + (t.endsWithNewline ? 0 : 1);

/** True when the check was given up or its time for notes has passed: nothing more is written. */
const halted = (d: NoteDeps, b: NoteBudget): boolean => !d.alive() || d.now() >= b.end;
/** True when the budget has no note or no log byte left. */
const spent = (b: NoteBudget): boolean => b.notes <= 0 || b.bytes <= 0;
/** True when the budget pays for one search for this line (the bytes of the line and its newline). */
const affords = (b: NoteBudget, line: string): boolean => b.notes > 0 && Math.min(LIVE_LOG_FIND_MAX, b.bytes) >= Buffer.byteLength(line) + 2;

/** Runs one unit of note work alone: when an earlier (maybe given-up) check still holds the lock, the unit is skipped, reported once. */
async function alone<T>(d: NoteDeps, busy: T, work: () => Promise<T>): Promise<T> {
  if (d.lock.busy) {
    d.actOnce(`${label(d)}: notes wait: a note of an earlier check is still being written`);
    return busy;
  }
  d.lock.busy = true;
  try {
    return await work();
  } finally {
    d.lock.busy = false;
  }
}

/**
 * Searches from `from` in chunks of up to 64 KiB until the line is found, the end of the log is reached, the budget cannot pay for
 * another chunk, or the check is halted (then `done` is false and `next` is where the search stopped). The budget is charged for the
 * bytes actually read.
 */
async function search(d: NoteDeps, r: NoteLog, runId: string, from: number, line: string, budget: NoteBudget): Promise<LogLineSearch> {
  const need = Buffer.byteLength(line) + 2;
  let pos = from;
  while (Math.min(LIVE_LOG_FIND_MAX, budget.bytes) >= need) {
    const res = await r.searchLogLine(runId, pos, line, Math.min(LIVE_LOG_FIND_MAX, budget.bytes));
    budget.bytes -= res.read;
    if (res.found || res.done) return res;
    pos = Math.max(res.next, pos + 1);
    if (halted(d, budget)) break;
  }
  return { found: false, next: pos, done: false, read: 0 };
}

/** The record of a note moved to another place; undefined (reported once) when the post log cannot be written, so the old record stays. */
async function moveRecord(d: NoteDeps, runId: string, p: { key: string; commentId: string; kind: IgnoredKind }, at: number): Promise<string | undefined> {
  const moved = noteKey(p.commentId, p.kind, at);
  if (moved === p.key) return moved;
  if ((await d.posts.replaceAsync(runId, d.posts.keys(runId).map((k) => (k === p.key ? moved : k)))) !== "saved") {
    if (d.alive()) d.actOnce(`${label(d)}: the record of the note of comment ${p.commentId} of run ${runId} could not be moved; the note is written at a later check`);
    return undefined;
  }
  return moved;
}

type Pending = { key: string; commentId: string; kind: IgnoredKind; offset: number };

/**
 * Works on one pending note. "cleared": the line is in the log and the record is gone. "later": the budget ran out, the check was given
 * up or its time passed, or the search has not reached the end of the log yet (the record keeps the place the search reached, so a
 * restart or the next check goes on from there). "failed": reported once. After every `await`, and before every write of the post log or
 * the live log, the check is asked whether it is still wanted: if not, nothing more is written.
 */
async function finishOneNow(d: NoteDeps, r: NoteLog, runId: string, p: Pending, budget: NoteBudget): Promise<"cleared" | "later" | "failed"> {
  if (spent(budget) || halted(d, budget)) return "later";
  budget.notes--;
  const line = ignoredLine(p.kind, p.commentId, d.tracker ?? JIRA_TRACKER);
  let at: { key: string; commentId: string; kind: IgnoredKind } = p;
  try {
    const found = await search(d, r, runId, p.offset, line, budget);
    if (halted(d, budget)) return "later";
    if (!found.found) {
      if (!found.done) {
        const moved = await moveRecord(d, runId, p, found.next);
        if (!d.alive()) return "later";
        return moved === undefined ? "failed" : "later";
      }
      // the whole stretch from the recorded place to the end of the log holds no such line: it is absent
      const tail = await r.logTail(runId);
      if (halted(d, budget)) return "later";
      const start = lineStartOf(tail);
      const key = await moveRecord(d, runId, p, start);
      if (key === undefined) return d.alive() ? "failed" : "later";
      at = { ...p, key };
      if (halted(d, budget)) return "later"; // the record names the place: the next check looks there first
      await r.liveLog(runId, tail.endsWithNewline ? line : `\n${line}`);
      if (halted(d, budget)) return "later";
      const check = await search(d, r, runId, start, line, budget);
      if (halted(d, budget)) return "later";
      if (!check.found) {
        if (!check.done) {
          const moved = await moveRecord(d, runId, at, check.next); // never written again
          if (!d.alive()) return "later";
          return moved === undefined ? "failed" : "later";
        }
        d.actOnce(`${label(d)}: a note for run ${runId} was written but is not in its log; it is checked at a later check`);
        return "failed";
      }
    }
  } catch (e) {
    if (!d.alive()) return "later"; // a check that was given up reports nothing: the record stays for the next check
    d.actOnce(`${label(d)}: a note for run ${runId} could not be written to its log: ${failure(e)}; it is written at a later check`);
    return "failed";
  }
  if (halted(d, budget)) return "later";
  if ((await d.posts.replaceAsync(runId, d.posts.keys(runId).filter((k) => k !== at.key))) !== "saved") {
    if (!d.alive()) return "later";
    d.actOnce(`${label(d)}: the record of the note of comment ${p.commentId} of run ${runId} could not be cleared; it is checked at the next check`);
    return "failed";
  }
  return "cleared";
}

const finishOne = (d: NoteDeps, r: NoteLog, runId: string, p: Pending, budget: NoteBudget): Promise<"cleared" | "later" | "failed"> =>
  alone(d, "later" as "cleared" | "later" | "failed", () => finishOneNow(d, r, runId, p, budget));

/**
 * Writes the lines of the notes recorded in the post log and not yet cleared (`note:<id>:<kind>:<offset>`), then clears each record.
 * The line is looked for from its recorded place on, as a whole line, in chunks of up to 64 KiB. A miss is not proof: the line is written
 * again only after the whole stretch from the recorded place to the current end of the log was searched without a match (only this
 * server writes the note). When the budget runs out first, the record is moved to the place the search reached and the next check goes
 * on from there. Before the write, the record is rewritten to the place where the line will start (so a failed or partial write never
 * leaves a record that names a place the line cannot reach); the line is written after a newline when the log ends in a partial line
 * (nothing is truncated: other processes may append to the log) and looked for again. The record is cleared only when the line is found.
 * "done" when every note is cleared; "failed" when one failed (reported once); "later" when one has to wait for a later check (silent).
 *
 * Only one note is worked on at a time in a watcher (the lock of `d`): the look-up, the record update, the write and the check of one
 * note are not interleaved with another check's.
 */
export async function finishPending(d: NoteDeps, r: NoteLog, runId: string, budget: NoteBudget): Promise<NoteResult> {
  let all = true;
  for (const p of pendingNotes(d.posts.keys(runId))) {
    const result = await finishOne(d, r, runId, p, budget);
    if (result === "failed") return "failed";
    if (result === "later") {
      all = false;
      if (halted(d, budget)) break;
    }
  }
  return all ? "done" : "later";
}

/**
 * Finishes the pending notes of the runs of this watcher, whether or not a run still waits for an answer (a note is never dropped).
 * It waits one turn of the event loop before each note, then stops when the check was given up, when the budget's `end` has passed or
 * when the budget is used up; the notes it did not reach stay recorded. `o.cursor` keeps the run it worked on last: the next check starts
 * with the run after it.
 */
export async function drainNotes(d: NoteDeps, r: NoteLog, runIds: readonly string[], o: { budget: NoteBudget; cursor: { after?: string } }): Promise<void> {
  const withNotes = runIds.filter((id) => pendingNotes(d.posts.keys(id)).length > 0).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const first = o.cursor.after === undefined ? -1 : withNotes.findIndex((id) => id > (o.cursor.after ?? ""));
  const start = Math.max(first, 0);
  for (const runId of [...withNotes.slice(start), ...withNotes.slice(0, start)]) {
    let cleared = true;
    while (cleared && pendingNotes(d.posts.keys(runId)).length > 0) {
      await nextTurn();
      if (halted(d, o.budget) || spent(o.budget)) return;
      const p = pendingNotes(d.posts.keys(runId))[0];
      if (!p) break;
      o.cursor.after = runId; // the next check starts with the run after this one
      cleared = (await finishOne(d, r, runId, p, o.budget)) === "cleared";
    }
  }
}

/**
 * Says once per comment, in the run's live log, that a comment was ignored. One write records the watermark (the largest noted id)
 * together with a note record that holds the offset where the line starts; then the line is written (built from the record, naming the
 * comment) and the record cleared. A restart between the steps finds the record and looks for the line: it is written when it is
 * missing, so the note is written exactly once.
 *
 * "later" when an ignored comment above the watermark has no record yet (the budget, the bytes one search needs, the time, the check or
 * the note lock did not allow it, or a delivery failed before the others were recorded): once the run resumes no later check looks at
 * its ignored comments, so the answer waits. "failed" when everything that can be recorded is, and a delivery failed or a record can never
 * fit (a full post log): reported once, the drain tries again, and the answer goes ahead. A record that could not be written (a storage
 * failure, an unreadable live log) is "later": the answer waits until it is saved. "done" otherwise.
 */
export async function noteIgnored(d: NoteDeps, r: NoteLog, runId: string, ignored: { comment: WorkComment; kind: IgnoredKind }[], budget: NoteBudget): Promise<NoteResult> {
  // an earlier check may still hold its record in memory only (its write is not finished): the answer waits for it
  if (ignored.length > 0 && d.lock.busy) {
    d.actOnce(`${label(d)}: notes wait: a note of an earlier check is still being written`);
    return "later";
  }
  const kindOf = new Map(ignored.map((x) => [x.comment.id, x.kind]));
  const t = d.tracker ?? JIRA_TRACKER;
  const unrecorded = (): WorkComment[] => unnoted(t, ignored.map((x) => x.comment), d.posts.keys(runId)).filter((c) => kindOf.has(c.id));
  const delivered = await finishPending(d, r, runId, budget);
  if (delivered === "failed") return unrecorded().length > 0 ? "later" : "failed";
  for (const c of unrecorded()) {
    const kind = kindOf.get(c.id);
    if (kind === undefined) continue;
    if (!affords(budget, ignoredLine(kind, c.id, t)) || halted(d, budget)) return "later"; // nothing is recorded: the comment is noted at a later check
    // "failed": a record that cannot be made at all (a full or unwritable post log, an unreadable live log) never holds back an answer
    const recorded = await alone<"ok" | "later" | "failed">(d, "later", async () => {
      let offset: number;
      try {
        offset = lineStartOf(await r.logTail(runId));
      } catch (e) {
        if (!d.alive()) return "later";
        d.actOnce(`${label(d)}: the live log of run ${runId} cannot be read: ${failure(e)}; its ignored comments are noted at a later check, the answer waits (answer on the run page to go on now)`);
        return "later";
      }
      if (halted(d, budget)) return "later";
      const kept = t.risingIds ? withoutIgnored(d.posts.keys(runId)) : d.posts.keys(runId);
      const saved = await d.posts.replaceAsync(runId, [...kept, ignoredKey(c.id), noteKey(c.id, kind, offset)]);
      if (!d.alive()) return "later";
      if (saved === "refused") {
        // the record can never fit: waiting cannot help, so the answer goes ahead
        d.actOnce(`${label(d)}: ${d.posts.problem ?? `the ${label(d)} post log cannot be written`}; the note of comment ${c.id} of run ${runId} may be missing from its log, an answer still goes ahead`);
        return "failed";
      }
      if (saved === "failed") {
        d.actOnce(`${label(d)}: ${d.posts.problem ?? `the ${label(d)} post log cannot be written`}; the note of comment ${c.id} of run ${runId} is not recorded yet, the answer waits (answer on the run page to go on now)`);
        return "later";
      }
      return "ok";
    });
    if (recorded !== "ok") return recorded;
    const result = await finishPending(d, r, runId, budget);
    if (result === "failed") return unrecorded().length > 0 ? "later" : "failed";
  }
  return "done";
}
