import { setImmediate as nextTurn } from "node:timers/promises";
import type { WorkComment } from "../work-sources/contract.js";
import { LIVE_LOG_FIND_MAX, type LogLineSearch } from "../engine/state.js";
import { errorLine } from "../errors.js";
import type { JiraPostLog } from "./jira-post-log.js";
import { ignoredKey, ignoredLine, ignoredSince, ignoredWatermark, noteKey, pendingNotes, withoutIgnored, type IgnoredKind } from "./jira-replies.js";

/** What the notes need from a run's live log. Each call throws when the log cannot be read or written. */
export interface NoteLog {
  /** Writes one line to the run's live log. Throws when the line was not written. */
  liveLog(runId: string, line: string): void;
  /** The size of the run's live log in bytes, and whether it ends in a newline (or is empty). */
  logTail(runId: string): { size: number; endsWithNewline: boolean };
  /**
   * Looks for this whole line (followed by a newline) from byte `from` on, reading at most about `maxBytes`. A miss says whether the
   * search reached the end of the log, and where to go on when it did not.
   */
  searchLogLine(runId: string, from: number, line: string, maxBytes: number): LogLineSearch;
}

export interface NoteDeps {
  posts: JiraPostLog;
  actOnce(message: string): void;
}

/** What one check may spend on notes: how many it works on, and how many bytes of run logs it reads. Shared by the drain and the reply phase. */
export interface NoteBudget {
  notes: number;
  bytes: number;
}
/** The most notes one check works on, the most log bytes it reads for them, and the time the drain has. */
export const JIRA_NOTES_PER_CHECK = 20;
export const JIRA_NOTE_BYTES_PER_CHECK = 1_048_576;
export const JIRA_NOTE_PHASE_MS = 60_000;

export const noteBudget = (): NoteBudget => ({ notes: JIRA_NOTES_PER_CHECK, bytes: JIRA_NOTE_BYTES_PER_CHECK });

const failure = (e: unknown) => errorLine(e instanceof Error ? e.message : String(e));

/** Where a new line starts: the end of the log, or one byte further when the last line has no newline (a newline ends it first). */
export const lineStartOf = (t: { size: number; endsWithNewline: boolean }): number => t.size + (t.endsWithNewline ? 0 : 1);

/** True when the check's budget has no note or no log byte left. */
export const budgetUsedUp = (b: NoteBudget): boolean => b.notes <= 0 || b.bytes <= 0;
const spent = budgetUsedUp;

/**
 * Searches from `from` in chunks of up to 64 KiB until the line is found, the end of the log is reached, or the budget cannot pay for
 * another chunk (then `done` is false and `next` is where the search stopped). The budget is charged for the bytes actually read.
 */
function search(r: NoteLog, runId: string, from: number, line: string, budget: NoteBudget): LogLineSearch {
  const need = Buffer.byteLength(line) + 2;
  let pos = from;
  while (Math.min(LIVE_LOG_FIND_MAX, budget.bytes) >= need) {
    const res = r.searchLogLine(runId, pos, line, Math.min(LIVE_LOG_FIND_MAX, budget.bytes));
    budget.bytes -= res.read;
    if (res.found || res.done) return res;
    pos = Math.max(res.next, pos + 1);
  }
  return { found: false, next: pos, done: false, read: 0 };
}

/** The record of a note moved to another place; undefined (reported once) when the post log cannot be written, so the old record stays. */
function moveRecord(d: NoteDeps, runId: string, p: { key: string; commentId: string; kind: IgnoredKind }, at: number): string | undefined {
  const moved = noteKey(p.commentId, p.kind, at);
  if (moved === p.key) return moved;
  if (!d.posts.replace(runId, d.posts.keys(runId).map((k) => (k === p.key ? moved : k)))) {
    d.actOnce(`Jira: the record of the note of comment ${p.commentId} of run ${runId} could not be moved; the note is written at a later check`);
    return undefined;
  }
  return moved;
}

/**
 * Works on one pending note. "cleared": the line is in the log and the record is gone. "later": the budget ran out or the search has not
 * reached the end of the log yet (the record keeps the place the search reached, so a restart or the next check goes on from there).
 * "failed": reported once. The look-up, the record update, the write and the check run in one turn (no `await`).
 */
function finishOne(d: NoteDeps, r: NoteLog, runId: string, p: { key: string; commentId: string; kind: IgnoredKind; offset: number }, budget: NoteBudget): "cleared" | "later" | "failed" {
  if (spent(budget)) return "later";
  budget.notes--;
  const line = ignoredLine(p.kind, p.commentId);
  let at: { key: string; commentId: string; kind: IgnoredKind } = p;
  try {
    const found = search(r, runId, p.offset, line, budget);
    if (!found.found) {
      if (!found.done) return moveRecord(d, runId, p, found.next) === undefined ? "failed" : "later";
      // the whole stretch from the recorded place to the end of the log holds no such line: it is absent
      const tail = r.logTail(runId);
      const start = lineStartOf(tail);
      const key = moveRecord(d, runId, p, start);
      if (key === undefined) return "failed";
      at = { ...p, key };
      r.liveLog(runId, tail.endsWithNewline ? line : `\n${line}`);
      const check = search(r, runId, start, line, budget);
      if (!check.found) {
        if (!check.done) return moveRecord(d, runId, at, check.next) === undefined ? "failed" : "later"; // never written again
        d.actOnce(`Jira: a note for run ${runId} was written but is not in its log; it is checked at a later check`);
        return "failed";
      }
    }
  } catch (e) {
    d.actOnce(`Jira: a note for run ${runId} could not be written to its log: ${failure(e)}; it is written at a later check`);
    return "failed";
  }
  if (!d.posts.replace(runId, d.posts.keys(runId).filter((k) => k !== at.key))) {
    d.actOnce(`Jira: the record of the note of comment ${p.commentId} of run ${runId} could not be cleared; it is checked at the next check`);
    return "failed";
  }
  return "cleared";
}

/**
 * Writes the lines of the notes recorded in the post log and not yet cleared (`note:<id>:<kind>:<offset>`), then clears each record.
 * The line is looked for from its recorded place on, as a whole line, in chunks of up to 64 KiB. A miss is not proof: the line is written
 * again only after the whole stretch from the recorded place to the current end of the log was searched without a match (only this
 * server writes the note). When the budget runs out first, the record is moved to the place the search reached and the next check goes
 * on from there. Before the write, the record is rewritten to the place where the line will start (so a failed or partial write never
 * leaves a record that names a place the line cannot reach); the line is written after a newline when the log ends in a partial line
 * (nothing is truncated: other processes may append to the log) and looked for again. The record is cleared only when the line is found.
 * True when every note is cleared; false when one failed (reported once) or one has to wait for a later check (silent).
 *
 * There is no `await` in here: the look-up, the record update, the write and the check run in one turn, so no other check of this
 * server writes in between.
 */
export function finishPending(d: NoteDeps, r: NoteLog, runId: string, budget: NoteBudget = noteBudget()): boolean {
  let all = true;
  for (const p of pendingNotes(d.posts.keys(runId))) {
    const result = finishOne(d, r, runId, p, budget);
    if (result === "failed") return false;
    if (result === "later") all = false;
  }
  return all;
}

export interface DrainDeps extends NoteDeps {
  /** False when the check was given up. */
  alive(): boolean;
  now(): number;
}

/**
 * Finishes the pending notes of the runs of this watcher, whether or not a run still waits for an answer (a note is never dropped).
 * It waits one turn of the event loop before each note, then stops when the check was given up, when `o.end` has passed or when the
 * budget is used up; the notes it did not reach stay recorded. `o.cursor` keeps the run it worked on last: the next check starts with the
 * run after it.
 */
export async function drainNotes(d: DrainDeps, r: NoteLog, runIds: readonly string[], o: { end: number; budget: NoteBudget; cursor: { after?: string } }): Promise<void> {
  const withNotes = runIds.filter((id) => pendingNotes(d.posts.keys(id)).length > 0).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const first = o.cursor.after === undefined ? -1 : withNotes.findIndex((id) => id > (o.cursor.after ?? ""));
  const start = Math.max(first, 0);
  for (const runId of [...withNotes.slice(start), ...withNotes.slice(0, start)]) {
    let cleared = true;
    while (cleared && pendingNotes(d.posts.keys(runId)).length > 0) {
      await nextTurn();
      if (!d.alive() || d.now() >= o.end || spent(o.budget)) return;
      const p = pendingNotes(d.posts.keys(runId))[0];
      if (!p) break;
      o.cursor.after = runId; // the next check starts with the run after this one
      cleared = finishOne(d, r, runId, p, o.budget) === "cleared";
    }
  }
}

/**
 * Says once per comment, in the run's live log, that a comment was ignored. One write records the watermark (the largest noted id)
 * together with a note record that holds the offset where the line starts; then the line is written (built from the record, naming the
 * comment) and the record cleared. A restart between the steps finds the record and looks for the line: it is written when it is
 * missing, so the note is written exactly once. A failure never stops an answer; it is reported and tried again at a later check.
 * False when a note failed or the budget of the check is used up (silent: the next check goes on).
 */
export function noteIgnored(d: NoteDeps, r: NoteLog, runId: string, ignored: { comment: WorkComment; kind: IgnoredKind }[], budget: NoteBudget = noteBudget()): boolean {
  if (!finishPending(d, r, runId, budget)) return false;
  const kindOf = new Map(ignored.map((x) => [x.comment.id, x.kind]));
  const todo = ignoredSince(ignored.map((x) => x.comment), ignoredWatermark(d.posts.keys(runId)));
  for (const c of todo) {
    const kind = kindOf.get(c.id);
    if (kind === undefined) continue;
    if (spent(budget)) return false; // nothing is recorded: the watermark stays, the comment is noted at a later check
    let offset: number;
    try {
      offset = lineStartOf(r.logTail(runId));
    } catch (e) {
      d.actOnce(`Jira: the live log of run ${runId} cannot be read: ${failure(e)}; its ignored comments are noted at a later check`);
      return false;
    }
    if (!d.posts.replace(runId, [...withoutIgnored(d.posts.keys(runId)), ignoredKey(c.id), noteKey(c.id, kind, offset)])) {
      d.actOnce(`Jira: ${d.posts.problem ?? "the Jira post log cannot be written"}; the note of comment ${c.id} of run ${runId} may be missing from its log, an answer still goes ahead`);
      return false;
    }
    if (!finishPending(d, r, runId, budget)) return false;
  }
  return true;
}
