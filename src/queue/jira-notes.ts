import type { WorkComment } from "../work-sources/contract.js";
import { errorLine } from "../errors.js";
import type { JiraPostLog } from "./jira-post-log.js";
import { ignoredKey, ignoredLine, ignoredSince, ignoredWatermark, noteKey, pendingNotes, withoutIgnored, type IgnoredKind } from "./jira-replies.js";

/** What the notes need from a run's live log. Each call throws when the log cannot be read or written. */
export interface NoteLog {
  /** Writes one line to the run's live log. Throws when the line was not written. */
  liveLog(runId: string, line: string): void;
  /** The size of the run's live log in bytes, and whether it ends in a newline (or is empty). */
  logTail(runId: string): { size: number; endsWithNewline: boolean };
  /** Where (a byte offset, at or after `from`) the log holds this whole line, followed by a newline; undefined when it does not (in a bounded window). */
  findLogLine(runId: string, from: number, line: string): number | undefined;
}

export interface NoteDeps {
  posts: JiraPostLog;
  actOnce(message: string): void;
}

const failure = (e: unknown) => errorLine(e instanceof Error ? e.message : String(e));

/** Where a new line starts: the end of the log, or one byte further when the last line has no newline (a newline ends it first). */
export const lineStartOf = (t: { size: number; endsWithNewline: boolean }): number => t.size + (t.endsWithNewline ? 0 : 1);

/**
 * Writes the lines of the notes recorded in the post log and not yet cleared (`note:<id>:<kind>:<offset>`), then clears each record.
 * The line is looked for from its recorded place on, in a bounded window, as a whole line. A line found is not written again. When it is
 * missing, the place where it will start is worked out, the record is rewritten to that place first (so a failed or partial write never
 * leaves a record that names a place the line cannot reach), then the line is written (after a newline when the log ends in a partial line;
 * nothing is truncated: other processes may append to the log) and looked for again. The record is cleared only when the line is found.
 * False when one failed (reported once).
 *
 * There is no `await` in here: the look-up, the record update, the write and the check run in one turn, so no other check of this
 * server writes in between.
 */
export function finishPending(d: NoteDeps, r: NoteLog, runId: string): boolean {
  for (const p of pendingNotes(d.posts.keys(runId))) {
    const line = ignoredLine(p.kind, p.commentId);
    let key = p.key;
    try {
      if (r.findLogLine(runId, p.offset, line) === undefined) {
        const tail = r.logTail(runId);
        const at = lineStartOf(tail);
        if (at !== p.offset) {
          const moved = noteKey(p.commentId, p.kind, at);
          if (!d.posts.replace(runId, d.posts.keys(runId).map((k) => (k === p.key ? moved : k)))) {
            d.actOnce(`Jira: the record of the note of comment ${p.commentId} of run ${runId} could not be moved; the note is written at a later check`);
            return false;
          }
          key = moved;
        }
        r.liveLog(runId, tail.endsWithNewline ? line : `\n${line}`);
        if (r.findLogLine(runId, at, line) === undefined) {
          d.actOnce(`Jira: a note for run ${runId} was written but is not in its log; it is checked at a later check`);
          return false;
        }
      }
    } catch (e) {
      d.actOnce(`Jira: a note for run ${runId} could not be written to its log: ${failure(e)}; it is written at a later check`);
      return false;
    }
    if (!d.posts.replace(runId, d.posts.keys(runId).filter((k) => k !== key))) {
      d.actOnce(`Jira: the record of the note of comment ${p.commentId} of run ${runId} could not be cleared; it is checked at the next check`);
      return false;
    }
  }
  return true;
}

/** Finishes the pending notes of every run of this watcher, whether or not it still waits for an answer (a note is never dropped). */
export function drainNotes(d: NoteDeps, r: NoteLog, runIds: string[]): void {
  for (const runId of runIds) if (pendingNotes(d.posts.keys(runId)).length > 0) finishPending(d, r, runId);
}

/**
 * Says once per comment, in the run's live log, that a comment was ignored. One write records the watermark (the largest noted id)
 * together with a note record that holds the offset where the line starts; then the line is written (built from the record, naming the
 * comment) and the record cleared. A restart between the steps finds the record and looks for the line: it is written when it is
 * missing, so the note is written exactly once. A failure never stops an answer; it is reported and tried again at a later check.
 * False when a note failed.
 */
export function noteIgnored(d: NoteDeps, r: NoteLog, runId: string, ignored: { comment: WorkComment; kind: IgnoredKind }[]): boolean {
  if (!finishPending(d, r, runId)) return false;
  const kindOf = new Map(ignored.map((x) => [x.comment.id, x.kind]));
  const todo = ignoredSince(ignored.map((x) => x.comment), ignoredWatermark(d.posts.keys(runId)));
  for (const c of todo) {
    const kind = kindOf.get(c.id);
    if (kind === undefined) continue;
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
    if (!finishPending(d, r, runId)) return false;
  }
  return true;
}
