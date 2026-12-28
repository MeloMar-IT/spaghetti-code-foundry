import { prepareAuditBatchLocked } from "./audit.js";
import { searchAuditLocked } from "./audit-tail.js";
import { StoreError } from "./store.js";
import { readUsersFile, writeUsersFileLocked, type User } from "./users.js";

/**
 * The `grant-change` lines of identity provider group changes that are not written yet (#1847). Each one is kept on its account
 * (`owedAudit`), saved in the same write as the grants, so the change and its evidence cannot part. A replay writes the line, then
 * removes the entry. A line that is already in the log (a stop between those two) is not written again.
 *
 * A replay runs inside a sign-in, so one call does a bounded amount of work: some lines, and one pass over a limited part of the
 * log. What is left stays owed, and how far the log was read is kept on the entries, so the next call goes on from there.
 */

/** The most lines one call writes. */
export const REPLAY_LINES = 50;
/** The most bytes of the log one call reads. */
export const REPLAY_BYTES = 4 * 1024 * 1024;

type Owed = NonNullable<User["owedAudit"]>[number];

export interface GrantReplay {
  /** How many lines are still owed. */
  left: number;
  /** True when lines are left and this call got further, so calling again helps. */
  more: boolean;
}

/** Appends the line. "down": the log cannot be written now. "bad": only this line cannot be written. */
function append(userId: string, o: Owed): "written" | "down" | "bad" {
  try {
    const log = prepareAuditBatchLocked(userId, [{ action: "grant-change", result: "ok", target: userId, detail: o.detail }], o.time);
    try {
      log.write();
    } finally {
      log.close();
    }
    return "written";
  } catch (e) {
    return e instanceof StoreError ? "down" : "bad";
  }
}

/**
 * Writes the next owed lines and removes their entries. Only inside withAuthLock. Throws when users.json or the log cannot be read, or
 * users.json cannot be written: every entry then stays, and lines that were written are found in the log by a later call.
 */
export function replayGrantLinesLocked(limits: { lines?: number; bytes?: number } = {}): GrantReplay {
  const file = readUsersFile();
  const all = file.users.flatMap((u) => (u.owedAudit ?? []).map((o) => ({ userId: u.id, o })));
  if (!all.length) return { left: 0, more: false };
  const batch = all.slice(0, limits.lines ?? REPLAY_LINES);
  const search = searchAuditLocked(
    batch.map(({ userId, o }) => ({
      mark: o,
      matches: (l) => l.time === o.time && l.by === userId && l.action === "grant-change" && l.target === userId && l.detail === o.detail,
    })),
    limits.bytes ?? REPLAY_BYTES,
  );

  const done = new Set<Owed>();
  const moved = new Map<Owed, Owed>();
  let down = false;
  batch.forEach(({ userId, o }, i) => {
    if (!search.found[i] && search.complete && !down) {
      const r = append(userId, o);
      if (r === "written") done.add(o);
      down = r === "down";
    }
    if (search.found[i]) done.add(o);
    const mark = search.marks[i];
    if (!done.has(o) && mark && (mark.logFile !== o.logFile || mark.logAt !== o.logAt)) moved.set(o, { ...o, ...mark });
  });

  const left = all.length - done.size;
  if (!done.size && !moved.size) return { left, more: false };
  const users = file.users.map((u): User => {
    if (!u.owedAudit) return u;
    const { owedAudit, ...rest } = u;
    const kept = owedAudit.filter((o) => !done.has(o)).map((o) => moved.get(o) ?? o);
    return kept.length ? { ...rest, owedAudit: kept } : rest;
  });
  writeUsersFileLocked({ ...file, users });
  return { left, more: left > 0 && !down };
}
