import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { auditPath } from "./audit.js";
import { StoreError } from "./store.js";

/**
 * A bounded search in the audit log for the lines a replay may already have written (#1847). A place in the log is a byte offset plus
 * the file it belongs to: a clean-up (`purgeAudit`) or a restore replaces the file, and an offset in the old file then says nothing.
 */
export interface AuditMark {
  /** Which file: see `fileId`. "none" when there was no log. */
  logFile: string;
  /** No line that is looked for starts before this byte of that file. */
  logAt: number;
}

const NONE: AuditMark = { logFile: "none", logAt: 0 };
const CHUNK = 64 * 1024;
/** A longer line is skipped as a whole, as every reader of the log does. */
const MAX_LINE = 64 * 1024;

/** The creation time guards against a reused inode number. */
const fileId = (st: Stats): string => `${st.ino}:${Math.trunc(st.birthtimeMs)}`;

/** The end of the log now. Never throws: a log that cannot be looked at gives the mark that makes a later search start at the beginning. */
export function auditMark(): AuditMark {
  try {
    const st = lstatSync(auditPath());
    return st.isFile() ? { logFile: fileId(st), logAt: st.size } : NONE;
  } catch {
    return NONE;
  }
}

/** Opens the log for reading. Undefined when it is missing. Never waits: a named pipe is refused, not opened for a writer that never comes. */
function openLog(): number | undefined {
  const refused = () => new StoreError("unreadable", auditPath(), "cannot be read");
  let fd: number | undefined;
  try {
    if (!lstatSync(auditPath()).isFile()) throw refused();
    fd = openSync(auditPath(), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) throw refused(); // replaced since the look above
    return fd;
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e instanceof StoreError ? e : refused();
  }
}

export interface Wanted {
  mark: AuditMark;
  matches: (line: Record<string, unknown>) => boolean;
}
export interface AuditSearch {
  /** For each wanted line: whether it is in the part that was read. */
  found: boolean[];
  /** For each wanted line: where a later search may go on. */
  marks: AuditMark[];
  /** True when the end of the log was reached, so a line that was not found is not in the log. */
  complete: boolean;
}

/**
 * Looks for all wanted lines in one pass, from the earliest place any of them can be. Reads at most about `budget` bytes, then stops
 * with `complete` false; the returned marks let the next call go on from there. Throws a StoreError when the log cannot be read.
 * Only inside withAuthLock.
 */
export function searchAuditLocked(wanted: readonly Wanted[], budget: number): AuditSearch {
  const found = wanted.map(() => false);
  const fd = openLog();
  if (fd === undefined) return { found, marks: wanted.map(() => NONE), complete: true };
  try {
    const st = fstatSync(fd);
    const logFile = fileId(st);
    const starts = wanted.map(({ mark }) => (mark.logFile === logFile && mark.logAt <= st.size ? mark.logAt : 0));
    const first = starts.reduce((m, s) => Math.min(m, s), st.size);

    const look = (bytes: Buffer, at: number) => {
      if (!bytes.includes('"grant-change"')) return; // cheap: most lines are something else
      let line: unknown;
      try {
        line = JSON.parse(bytes.toString("utf8"));
      } catch {
        return;
      }
      if (typeof line !== "object" || line === null) return;
      const record = line as Record<string, unknown>;
      wanted.forEach((w, i) => {
        if (at >= (starts[i] ?? 0) && w.matches(record)) found[i] = true;
      });
    };

    const buf = Buffer.alloc(CHUNK);
    let pos = first;
    let lineAt = first; // where the line that is not finished yet starts
    let rest: Buffer = Buffer.alloc(0); // its bytes so far; empty while it is skipped
    let skipping = false;
    let n = readSync(fd, buf, 0, CHUNK, pos);
    while (n > 0) {
      const chunk = buf.subarray(0, n);
      let from = 0;
      let nl = chunk.indexOf(0x0a);
      while (nl !== -1) {
        if (!skipping && rest.length + nl - from <= MAX_LINE) look(Buffer.concat([rest, chunk.subarray(from, nl)]), lineAt);
        rest = Buffer.alloc(0);
        skipping = false;
        from = nl + 1;
        lineAt = pos + from;
        nl = chunk.indexOf(0x0a, from);
      }
      if (!skipping) rest = Buffer.concat([rest, chunk.subarray(from)]);
      if (rest.length > MAX_LINE) {
        skipping = true;
        rest = Buffer.alloc(0);
      }
      pos += n;
      n = pos - first >= budget ? 0 : readSync(fd, buf, 0, CHUNK, pos);
    }
    const complete = pos >= st.size;
    if (complete && rest.length) look(rest, lineAt); // a last line without a newline
    // inside a line that is skipped, going on from its start would read it again for ever
    const reached = skipping ? pos : lineAt;
    return { found, marks: starts.map((s) => ({ logFile, logAt: Math.max(s, reached) })), complete };
  } finally {
    closeSync(fd);
  }
}
