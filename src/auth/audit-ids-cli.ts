import { closeSync, existsSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "./store.js";
import { auditPath, prepareAuditLocked, type AuditRecord } from "./audit.js";
import { auditIdsPath, readAuditIds } from "./audit-ids.js";
import type { UserIo } from "./cli.js";

export const AUDIT_IDS_USAGE = "usage: scf audit ids on [--older-versions-read-ids] | off | status";
/** The option that says the admin has checked that no older version reads this data folder (or that it reads ids too). */
export const CONFIRM_OPTION = "older-versions-read-ids";
/** Said before the switch is turned on: a version before this one skips a line with an id. */
export const ON_WARNING = "A version before this one skips lines with an id: turn this on only when no older version reads this data folder, and the version the self-update falls back to reads ids too.";

const word = (on: boolean): string => (on ? "on" : "off");

/** The journal of a change of the switch: written before the switch, removed after the audit line is in the log. */
export const auditIdsIntentPath = (): string => join(dataHome(), "audit-ids-intent.json");

export const AuditIdsIntentSchema = z
  .object({ version: z.literal(1), by: z.literal("cli"), time: z.iso.datetime(), was: z.boolean(), on: z.boolean(), eventId: z.uuid().optional() })
  .strict();
export type AuditIdsIntent = z.infer<typeof AuditIdsIntentSchema>;

/** The pending change; undefined when there is none. A damaged file throws the StoreError of readJsonFile. */
export function readAuditIdsIntent(): AuditIdsIntent | undefined {
  return readJsonFile<AuditIdsIntent | undefined>(auditIdsIntentPath(), AuditIdsIntentSchema, undefined);
}

const lineOf = (i: AuditIdsIntent) => ({ action: "settings-change" as const, result: "ok" as const, target: "audit-ids", detail: `${word(i.was)} -> ${word(i.on)}` });

/** The newest bytes of the audit log that recovery reads for an owed line (#2168). A bounded read under the lock. */
export const SETTLE_TAIL_BYTES = 8 * 1024 * 1024;
const TAIL_CHUNK = 64 * 1024;
const LineSchema = z.object({ time: z.string(), by: z.string(), action: z.string(), target: z.string().optional(), detail: z.string().optional(), id: z.string().optional() });
type Line = z.infer<typeof LineSchema>;

/** A line of the log, or undefined when it is not one (a damaged or empty line is skipped, as the reader does). */
function parseLine(bytes: Buffer): Line | undefined {
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  const parsed = LineSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** Is this line the one the journal owes: same change (time, actor, action, target, detail) and the same id (none when ids are off). */
function ownLine(r: Line, i: AuditIdsIntent): boolean {
  const ev = lineOf(i);
  return r.time === i.time && r.by === "cli" && r.action === ev.action && r.target === ev.target && r.detail === ev.detail
    && (i.eventId === undefined ? r.id === undefined : r.id === i.eventId);
}

const lastNewline = (b: Buffer, before: number): number => (before > 0 ? b.lastIndexOf(10, before - 1) : -1);

/**
 * Reads the log backwards, newest line first, and says whether the owed line is there. "absent" when the first line older
 * than the change comes before it (lines are appended in time order). Throws a StoreError when `limit` bytes end before
 * that, so the journal is kept and nothing is guessed. Only inside withAuthLock.
 */
function owedLineState(i: AuditIdsIntent, limit: number): "found" | "absent" {
  const file = auditPath();
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw new StoreError("unreadable", file, "cannot be read");
  }
  const look = (bytes: Buffer): "found" | "absent" | undefined => {
    const parsed = parseLine(bytes);
    if (!parsed) return undefined;
    if (ownLine(parsed, i)) return "found";
    return Date.parse(parsed.time) < Date.parse(i.time) ? "absent" : undefined;
  };
  try {
    let pos = fstatSync(fd).size;
    let read = 0;
    let tail = Buffer.alloc(0); // the bytes after `pos` that do not end a line yet
    while (pos > 0) {
      if (read >= limit) throw new StoreError("too-large", file, "is too large to settle an audit ids change; the change waits");
      const len = Math.min(TAIL_CHUNK, pos, limit - read);
      pos -= len;
      read += len;
      const buf = Buffer.alloc(len);
      if (readSync(fd, buf, 0, len, pos) !== len) throw new StoreError("unreadable", file, "cannot be read");
      tail = Buffer.concat([buf, tail]);
      let end = tail.length;
      for (let nl = lastNewline(tail, end); nl !== -1; nl = lastNewline(tail, end)) {
        const got = look(tail.subarray(nl + 1, end));
        if (got) return got;
        end = nl;
      }
      tail = tail.subarray(0, end);
    }
    return look(tail) ?? "absent";
  } finally {
    closeSync(fd);
  }
}

/**
 * The keeper of the clean-up (#2168): while a journal is pending, its change's lines stay however old they are, so a
 * line that is still owed is never removed and written again. A damaged journal keeps them too. Only inside withAuthLock.
 */
export function auditIdsKeeperLocked(): (r: AuditRecord) => boolean {
  let pending = true;
  try {
    pending = readAuditIdsIntent() !== undefined;
  } catch {
    // a damaged journal: keep the lines
  }
  return (r) => pending && r.action === "settings-change" && r.target === "audit-ids";
}

/**
 * Settles a change that was journaled but not finished. Only inside withAuthLock.
 * - The switch does not show the change: it never happened, the journal is dropped and no line is written.
 * - The switch shows it and the line is in the log: the journal is removed.
 * - The switch shows it and the line is missing: the line is written once (same time and id), then the journal is removed.
 * A StoreError or a write error keeps the journal.
 */
export function settleAuditIdsLocked(o?: { tailLimit?: number }): "none" | "written" | "found" | "dropped" {
  const intent = readAuditIdsIntent();
  if (!intent) return "none";
  const file = readAuditIds();
  if (!file || file.on !== intent.on || file.changed !== intent.time) {
    rmSync(auditIdsIntentPath(), { force: true });
    return "dropped";
  }
  if (owedLineState(intent, o?.tailLimit ?? SETTLE_TAIL_BYTES) === "found") {
    rmSync(auditIdsIntentPath(), { force: true });
    return "found";
  }
  const ev = lineOf(intent);
  const log = prepareAuditLocked("cli", { ...ev, ...(intent.eventId ? { id: intent.eventId } : {}) }, intent.time, intent.on);
  try {
    log.write();
  } finally {
    log.close();
  }
  rmSync(auditIdsIntentPath(), { force: true });
  return "written";
}

/** At the start of the server: settles a pending change. Never throws; logs one fixed line when it cannot settle. */
export function replayAuditIdsChange(log: (m: string) => void = () => undefined): void {
  try {
    if (!existsSync(auditIdsIntentPath())) return;
    withAuthLock(() => settleAuditIdsLocked());
  } catch {
    try {
      log("audit ids: the pending change cannot be settled");
    } catch {
      // the log sink is not ours to fix
    }
  }
}

/**
 * Turns the audit line ids on or off (#2132, #2168). A damaged `audit-ids.json` is reported (a StoreError) and left as it is.
 * Order: settle an earlier change, open the log, save the journal, save the switch, add the line, remove the journal.
 * A crash or failure between the writes is settled by the next call or at the start of the server, so a success line
 * is written exactly once and only for a change that was made.
 */
export function setAuditIds(on: boolean, now = new Date(), o?: { prepareAudit?: typeof prepareAuditLocked }): "changed" | "unchanged" {
  return withAuthLock(() => {
    try {
      settleAuditIdsLocked();
    } catch (e) {
      if (e instanceof StoreError && e.file === auditIdsIntentPath()) throw e;
      throw new Error("an earlier change of audit ids still waits for its audit line; nothing was changed", { cause: e });
    }
    const was = readAuditIds()?.on === true;
    if (was === on) return "unchanged";
    const time = now.toISOString();
    const eventId = on ? randomUUID() : undefined;
    const log = (o?.prepareAudit ?? prepareAuditLocked)("cli", { ...lineOf({ version: 1, by: "cli", time, was, on }), ...(eventId ? { id: eventId } : {}) }, time, on);
    try {
      writeJsonFile(auditIdsIntentPath(), { version: 1, by: "cli", time, was, on, ...(eventId ? { eventId } : {}) });
      try {
        writeJsonFile(auditIdsPath(), { version: 1, on, changed: time });
      } catch (e) {
        try {
          rmSync(auditIdsIntentPath(), { force: true });
        } catch {
          // a left-over journal is dropped later: the switch does not show it
        }
        throw new Error("the switch could not be saved; audit ids were not changed", { cause: e });
      }
      try {
        log.write();
      } catch (e) {
        throw new Error(
          `audit ids were turned ${word(on)}, but the audit line could not be written now; it is kept and written at the next "scf audit ids on|off" or at the start of the server`,
          { cause: e },
        );
      }
      try {
        rmSync(auditIdsIntentPath(), { force: true });
      } catch {
        // the line is in the log: a left-over journal is found and removed later
      }
    } finally {
      log.close();
    }
    return "changed";
  });
}

/** `scf audit ids on|off|status`. The syntax is checked before any file is read. */
export async function auditCommand(args: { positionals: string[]; values: Record<string, unknown> }, io: Pick<UserIo, "out">): Promise<number> {
  const [area, sub, ...rest] = args.positionals;
  if (area !== "ids" || (sub !== "on" && sub !== "off" && sub !== "status") || rest.length) throw new Error(AUDIT_IDS_USAGE);
  // the confirmation belongs to `on` only; any other option is refused
  const confirmed = args.values[CONFIRM_OPTION] === true;
  const extra = Object.entries(args.values).some(([k, v]) => v !== undefined && !(k === CONFIRM_OPTION && sub === "on"));
  if (extra) throw new Error(AUDIT_IDS_USAGE);

  if (sub === "status") {
    const file = readAuditIds();
    io.out(file?.on === true ? `audit ids: on (since ${file.changed})` : "audit ids: off");
    const waiting = readAuditIdsIntent();
    if (waiting) io.out(`a change to ${word(waiting.on)} waits for its audit line; it is written at the next start of the server or the next "scf audit ids on|off"`);
    return 0;
  }
  const on = sub === "on";
  if (on && readAuditIds()?.on !== true && !confirmed) {
    // the gate: the command cannot know which older version reads this folder, so the admin must say so before anything changes
    throw new Error(`${ON_WARNING}\nadd --${CONFIRM_OPTION} to turn audit ids on. Nothing was changed.\n${AUDIT_IDS_USAGE}`);
  }
  if (setAuditIds(on) === "unchanged") {
    io.out(`audit ids are already ${word(on)}; nothing was changed`);
    return 0;
  }
  if (on) {
    io.out(`audit ids are on: each new line of audit.jsonl gets an id. ${ON_WARNING}`);
  } else {
    io.out("audit ids are off: new lines get no id. Lines written with an id keep it");
  }
  return 0;
}
