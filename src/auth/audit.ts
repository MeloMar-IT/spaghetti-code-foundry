import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { basename, join } from "node:path";
import { z } from "zod";
import { clientOf } from "./audit-client.js";
import { auditIdsOn } from "./audit-ids.js";
import { authLockHeld, dataHome, openAppendLocked, replaceFileLocked, StoreError, withAuthLock } from "./store.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { auditCleanUp, auditLineWritten } from "../audit-sinks/contract.js";
import type { RemovedLine } from "../audit-sinks/cursor.js";

/**
 * The audit log: one JSON line per account change or event (a sign-in), in `audit.jsonl` (not `.json`, so the
 * data-folder move leaves it alone). The file is only appended; a reader skips lines that do not parse. A line never
 * holds a password, hash, token, key, name or e-mail. Lines also record actions made in the web interface; they never
 * hold a note or task text; the exception is a governance reason (autonomy-*), which is short free text with no credential. A settings line holds the old and new value, except for the masked keys (audit-changes.ts).
 * A `service-line` detail holds text a service account wrote itself (#884): it is the program's claim, checked only for its
 * shape, and never a token. A `service-start`, `service-stop` or `service-refuse` line (#941) is written when a change to `services:`
 * in config.yaml is applied; its target is the service name and its detail a fixed sentence.
 * A change the company directory makes through SCIM (#1709) has the actor `scim`; its lines never hold a user or group name.
 * A line may carry an `id` (a UUID, #2132) that a SIEM drops repeats by. A reader accepts it; a writer adds it only while
 * `audit-ids.json` is on, because an older version skips a line with a key it does not know.
 * After an append the audit sinks of plugins (#1713) are told to read the log; that never fails or delays the write.
 */
export const auditPath = () => join(dataHome(), "audit.jsonl");

const Role = z.enum(["admin", "user"]);
/** The actor of an automatic change made by the monitor (#647): not an account, so the audit shows it as `monitor`. */
export const MONITOR_ACTOR = "monitor";
/** The actor of a change the company directory made through SCIM (#1709): not an account, so the audit shows it as `scim`. */
export const SCIM_ACTOR = "scim";
/** The id of an audit line: a random UUID stored in the line, so a retry or a restart sends the same one. */
export const AuditIdSchema = z.uuid();
const Base = { id: AuditIdSchema.optional(), time: z.iso.datetime(), by: z.union([z.literal("cli"), z.literal(SCIM_ACTOR), z.uuid()]), userId: z.uuid() };

/** Actions of an event line. Later parts add names here. */
export const EVENT_ACTIONS = [
  "sign-in",
  "run-start",
  "run-cancel",
  "run-approve",
  "run-reject",
  "run-resume",
  "run-answer",
  "run-archive",
  "run-unarchive",
  "security-accept",
  "refinement-publish",
  "data-export-hold",
  "data-export-release",
  "data-import-confirm",
  "install-activate",
  "install-resume",
  "install-retire",
  "repo-add",
  "repo-change",
  "repo-remove",
  "repo-transfer",
  "app-repos-change",
  "credential-add",
  "credential-remove",
  "flow-publish",
  "autonomy-promote-request",
  "autonomy-promote",
  "autonomy-demote",
  "autonomy-set-initial",
  "component-promote",
  "settings-change",
  "restart-request",
  "restart-cancel",
  "limits-change",
  "turn-answer",
  "turn-approve",
  "turn-reject",
  "turn-retry",
  "view-as",
  "help-action",
  "help-ask",
  "help-delete",
  "help-export",
  "policy-restore",
  "policy-break-glass-start",
  "policy-break-glass-end",
  "skill-auto-approve",
  "skill-auto-update",
  "safe-point-restore",
  "campaign-pause",
  "campaign-resume",
  "campaign-stop",
  "campaign-take-back",
  "service-request",
  "service-line",
  "service-line-dropped",
  "service-token-rotate",
  "service-token-revoke",
  "service-start",
  "service-stop",
  "service-refuse",
  "ai-account-add",
  "ai-account-remove",
  "ai-account-assign",
  "ai-token-set",
  "ai-token-clear",
  "sonar-token-set",
  "sonar-token-clear",
  "copilot-token-set",
  "copilot-token-clear",
  "deploy-token-set",
  "deploy-token-clear",
  "budget-override",
  "mail-password-set",
  "mail-password-clear",
  "mail-test",
  "password-reset-mail",
  "second-factor-codes",
  "second-factor-off",
  "second-factor-on",
  "second-factor-reset",
  "role-create",
  "role-change",
  "role-delete",
  "grant-change",
  "fault-urgent",
  "hotfix-approve",
  "hotfix-decline",
  "platform-login-change",
  "deploy-start",
  "preview-start",
  "smoke-start",
  "scim-token-set",
  "scim-token-clear",
  "scim-user-change",
  "scim-group-change",
] as const;
export type EventAction = (typeof EVENT_ACTIONS)[number];
export const TARGET_MAX = 255;
export const DETAIL_MAX = 2000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const short = (max: number) => z.string().refine((s) => s.length >= 1 && s.length <= max && s === s.trim() && !CONTROL.test(s));
const EventSchema = z
  .object({
    time: z.iso.datetime(),
    by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal(MONITOR_ACTOR), z.literal(SCIM_ACTOR), z.uuid()]),
    action: z.enum(EVENT_ACTIONS),
    result: z.enum(["ok", "failed"]),
    userId: z.uuid().optional(),
    id: AuditIdSchema.optional(),
    target: short(TARGET_MAX).optional(),
    detail: short(DETAIL_MAX).optional(),
  })
  .strict()
  // one target at most, and a detail only as the second part of a `target` (or of the account an AI assignment is about)
  .refine((e) => (e.userId === undefined || e.target === undefined) && (e.detail === undefined || e.target !== undefined || (e.action === "ai-account-assign" && e.userId !== undefined)));

export const AuditEntrySchema = z.discriminatedUnion("action", [
  z.object({ ...Base, action: z.enum(["create", "password", "link", "edit", "unblock", "delete", "reset"]) }).strict(),
  z.object({ ...Base, action: z.literal("block"), stopWork: z.boolean().optional() }).strict(),
  z.object({ ...Base, action: z.literal("role"), oldRole: Role, newRole: Role }).strict(),
  EventSchema,
]);

export type AuditEntry = z.infer<typeof AuditEntrySchema>;

/** What a store call tells the log: the entry without the time and the actor. */
export type AccountAuditEvent =
  | { action: "create" | "password" | "link" | "edit" | "unblock" | "delete" | "reset"; userId: string }
  | { action: "block"; userId: string; stopWork?: boolean }
  | { action: "role"; userId: string; oldRole: "admin" | "user"; newRole: "admin" | "user" };
export interface ActionAuditEvent {
  action: (typeof EVENT_ACTIONS)[number];
  result: "ok" | "failed";
  userId?: string;
  target?: string;
  detail?: string;
}
/**
 * An event to write. `id` is set when the event must keep one id across a replay (a pending record holds it, #2132): the
 * line gets that id while ids are on, and a fresh one when it has none.
 */
export type AuditEvent = (AccountAuditEvent | ActionAuditEvent) & { id?: string };

/** The events with an id each, when ids are on: an event that already has one keeps it, so a pending record can hold it. */
export function withAuditIds<T extends AuditEvent>(events: readonly T[], ids: boolean): T[] {
  return events.map((e) => (ids && e.id === undefined ? { ...e, id: randomUUID() } : e));
}

export interface PreparedAudit {
  /** Adds the line. */
  write(): void;
  close(): void;
}

/**
 * Checks the entry and opens the log, so a log that cannot be written stops the action before it changes anything.
 * Only inside withAuthLock. Nothing is written until `write()`.
 */
export function prepareAuditLocked(by: string, event: AuditEvent, time = new Date().toISOString(), ids = auditIdsOn()): PreparedAudit {
  const entry = entryOf(by, event, time, ids);
  const file = openAppendLocked(auditPath());
  return {
    write() {
      try {
        file.append(JSON.stringify(entry));
      } catch (e) {
        if (e instanceof StoreError) {
          throw new StoreError(e.kind, auditPath(), "could not be written; the account change was made but is not in the audit log");
        }
        throw e;
      }
      auditLineWritten(); // only after the append; it never throws, waits or logs
    },
    close: () => file.close(),
  };
}

/**
 * Like prepareAuditLocked for several lines: every entry is checked and the log is opened before anything changes, and
 * write() adds the lines through that one handle, in order. It tries every line, then throws when one could not be
 * written. Only inside withAuthLock. `time` is given by a replay of lines of an earlier change.
 */
export function prepareAuditBatchLocked(by: string, events: readonly AuditEvent[], time = new Date().toISOString(), ids = auditIdsOn()): PreparedAudit {
  const entries = events.map((event) => entryOf(by, event, time, ids));
  const file = openAppendLocked(auditPath());
  return {
    write() {
      let missed = false;
      for (const entry of entries) {
        try {
          file.append(JSON.stringify(entry));
        } catch {
          missed = true; // a cut-off line is ended before the next one, so the lines after it stay whole
        }
      }
      auditLineWritten();
      if (missed) throw new StoreError("cannot-write", auditPath(), "could not be written; the account change was made but is not in the audit log");
    },
    close: () => file.close(),
  };
}

/** The entry of one line, checked against the schema. */
function entryOf(by: string, event: AuditEvent, time: string, ids: boolean) {
  // the id is written only while ids are on: an older reader refuses a line with a key it does not know
  const id = ids ? (event.id ?? randomUUID()) : undefined;
  const entry =
    "result" in event
      ? {
          time,
          by,
          action: event.action,
          result: event.result,
          ...(event.userId !== undefined ? { userId: event.userId } : {}),
          ...(event.target !== undefined ? { target: event.target } : {}),
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          ...(id !== undefined ? { id } : {}),
        }
      : {
          time,
          by,
          action: event.action,
          userId: event.userId,
          ...(event.action === "block" ? { stopWork: event.stopWork === true } : {}),
          ...("oldRole" in event ? { oldRole: event.oldRole, newRole: event.newRole } : {}),
          ...(id !== undefined ? { id } : {}),
        };
  if (!AuditEntrySchema.safeParse(entry).success) throw new Error("audit: the entry is not valid");
  return entry;
}

/** Adds one line now. Only inside withAuthLock. Throws when the entry is not valid or the file cannot be written. */
export function appendAuditLocked(by: string, event: AuditEvent): void {
  const log = prepareAuditLocked(by, event);
  try {
    log.write();
  } finally {
    log.close();
  }
}

/**
 * Adds one line now. Takes the lock itself, for callers that do not hold it (withAuthLock is not re-entrant).
 * The lock wait is synchronous: server code that must not hold the event loop passes `waitMs` 0.
 * Throws a StoreError when the lock or the file cannot be had.
 */
export function writeAudit(by: string, event: AuditEvent, waitMs?: number): void {
  withAuthLock(() => appendAuditLocked(by, event), waitMs);
}

/**
 * Adds one `ok` line for an action made in the web interface. Best effort: never throws, never waits for the lock.
 * A line that cannot be written is named in `log` (fixed words only).
 */
export function auditAction(log: ((msg: string) => void) | undefined, by: string, action: EventAction, target: string, detail?: string): void {
  try {
    writeAudit(by, { action, result: "ok", target, ...(detail !== undefined ? { detail } : {}) }, 0);
  } catch (e) {
    auditProblem(log, action, e);
  }
}

/** Like `auditAction`, but a line that cannot be written throws (#1766): the caller refuses the action. */
export function auditRequired(by: string, action: EventAction, target: string, detail?: string): void {
  writeAudit(by, { action, result: "ok", target, ...(detail !== undefined ? { detail } : {}) });
}

function auditProblem(log: ((msg: string) => void) | undefined, action: EventAction, e: unknown): void {
  try {
    log?.(e instanceof StoreError ? `audit: ${basename(e.file)} ${e.kind} (${action})` : `audit: audit.jsonl not-valid (${action})`);
  } catch {
    /* the log itself must not fail the action */
  }
}

/**
 * Adds one `ok` line per detail, all under one lock. Best effort like `auditAction`. A line the schema refuses is
 * skipped (one fixed-word line in `log` after the loop); a file that cannot be written stops the loop.
 */
export function auditActions(log: ((msg: string) => void) | undefined, by: string, action: EventAction, target: string, details: readonly string[]): void {
  if (!details.length) return;
  let skipped = 0;
  try {
    withAuthLock(() => {
      for (const detail of details) {
        try {
          appendAuditLocked(by, { action, result: "ok", target, detail });
        } catch (e) {
          if (e instanceof StoreError) throw e;
          skipped++;
        }
      }
    }, 0);
  } catch (e) {
    auditProblem(log, action, e);
    return;
  }
  if (skipped) auditProblem(log, action, new Error("not valid"));
}

// ---- reading -----------------------------------------------------------------------------------------

export const ACCOUNT_ACTIONS = ["create", "password", "link", "edit", "unblock", "delete", "block", "role"] as const;
/** Every action a reader can see: the account actions and the event actions. */
export const AUDIT_ACTIONS: readonly string[] = [...ACCOUNT_ACTIONS, ...EVENT_ACTIONS];

/** True for an account id as stored (a UUID, either case). */
export const isAccountId = (s: string): boolean => z.uuid().safeParse(s).success;

/** The time of an ISO text (with seconds and `Z` or an offset), as milliseconds; undefined for anything else. */
export function auditTime(s: string): number | undefined {
  if (!z.iso.datetime({ offset: true }).safeParse(s).success) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
}

/** One line of either kind, in one shape. */
export interface AuditRecord {
  time: string;
  by: string;
  action: string;
  result: "ok" | "failed";
  userId?: string;
  target?: string;
  detail?: string;
  /** The durable id of the line, when it was written with one (#2132). */
  id?: string;
}

export interface AuditFilter {
  user?: string;
  action?: string;
  /** Keeps the lines whose action starts with this text (for example `autonomy-`). */
  actionPrefix?: string;
  /** Keeps the lines with exactly this target text. */
  target?: string;
  /** Keeps the service lines whose client label holds this text, in any case (#877). */
  client?: string;
  from?: number;
  to?: number;
}

/** Maps a valid line of either kind to the view. Old account lines are `ok` and name the account as target. */
export function auditRecord(e: AuditEntry): AuditRecord {
  if ("result" in e) {
    return {
      time: e.time,
      by: e.by,
      action: e.action,
      result: e.result,
      ...(e.userId !== undefined ? { userId: e.userId } : {}),
      ...(e.target !== undefined ? { target: e.target } : {}),
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
      ...(e.id !== undefined ? { id: e.id } : {}),
    };
  }
  const base = { time: e.time, by: e.by, action: e.action, result: "ok" as const, userId: e.userId, ...(e.id !== undefined ? { id: e.id } : {}) };
  if (e.action === "role") return { ...base, detail: `${e.oldRole} -> ${e.newRole}` };
  if (e.action === "block" && e.stopWork === true) return { ...base, detail: "stop work" };
  return base;
}

const MAX_LINE = 64 * 1024;

/** Cuts chunks into the lines a reader reads: a line over MAX_LINE is skipped as a whole. */
function lineCutter() {
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  return {
    *push(chunk: Buffer): Generator<string> {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(10, start);
        const end = nl === -1 ? chunk.length : nl;
        if (!skipping) {
          size += end - start;
          if (size > MAX_LINE) {
            skipping = true;
            parts = [];
          } else parts.push(chunk.subarray(start, end));
        }
        if (nl === -1) break;
        if (!skipping) yield Buffer.concat(parts).toString("utf8");
        parts = [];
        size = 0;
        skipping = false;
        start = nl + 1;
      }
    },
    /** The last line, when it has no newline. */
    *end(): Generator<string> {
      if (!skipping && size > 0) yield Buffer.concat(parts).toString("utf8");
    },
  };
}

/** The lines of audit.jsonl, read in chunks. A missing file has none; anything else that cannot be read is a StoreError. */
async function* auditLines(): AsyncGenerator<string> {
  const file = auditPath();
  const unreadable = () => new StoreError("unreadable", file, "cannot be read");
  let regular: boolean;
  try {
    regular = lstatSync(file).isFile();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw unreadable();
  }
  if (!regular) throw unreadable();
  const stream = createReadStream(file);
  const cutter = lineCutter();
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) yield* cutter.push(chunk);
  } catch (e) {
    if (e instanceof StoreError) throw e;
    throw unreadable();
  } finally {
    stream.destroy();
  }
  yield* cutter.end();
}

/** The record of one line; undefined for a line that does not parse. */
function recordOf(line: string): AuditRecord | undefined {
  if (!line.trim()) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = AuditEntrySchema.safeParse(json);
  return parsed.success ? auditRecord(parsed.data) : undefined;
}

/**
 * The lines of the log read before the lock is taken: `records` are the kept lines that end before byte `at`, and `ino`
 * is the file they were read from. The log is only appended to, so these lines do not change; a replaced file (another
 * inode, as a clean-up makes) does not match and the snapshot is taken again.
 */
export interface AuditSnapshot {
  ino: number;
  at: number;
  records: AuditRecord[];
}

/** A read that stopped at a limit (its bytes or its time), not because the log is unreadable. */
export class SnapshotIncomplete extends Error {
  constructor(readonly reason: "bytes" | "deadline") {
    super(`the audit log look stopped at its limit (${reason})`);
    this.name = "SnapshotIncomplete";
  }
}

/** The limits of a snapshot read: `maxBytes` is the most the read may take in (SnapshotIncomplete past it); `done` ends the read early. */
export interface SnapshotLimit {
  maxBytes?: number;
  /** Stops the read when it fires (SnapshotIncomplete "deadline"), also while a read is still pending. */
  signal?: AbortSignal;
  /** Stops the read after the chunk in which a kept line satisfies it. The snapshot then holds the lines read so far. */
  done?: (r: AuditRecord) => boolean;
}

/**
 * Reads the log without the lock, in chunks, so the event loop is not held by a large file. Only the whole lines are
 * kept: `at` is the end of the last one, and a line still being written is left for `tailAuditLocked`. A missing file
 * is an empty snapshot; one that cannot be read, or one whose read goes past `limit.maxBytes`, is a StoreError. `chunk`
 * is for tests.
 */
export async function snapshotAudit(keep: (r: AuditRecord) => boolean, chunk = 64 * 1024, limit?: SnapshotLimit): Promise<AuditSnapshot> {
  const file = auditPath();
  const unreadable = () => new StoreError("unreadable", file, "cannot be read");
  const signal = limit?.signal;
  if (signal?.aborted) throw new SnapshotIncomplete("deadline");
  // The abort settles the wait by itself: destroying an fs stream waits for a read the OS already started, so the
  // deadline must not depend on it. The abandoned promise gets a catch, so a late failure is not unhandled.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return;
    onAbort = () => reject(new SnapshotIncomplete("deadline"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  const within = <T>(p: Promise<T>): Promise<T> => {
    if (!signal) return p;
    p.catch(() => undefined);
    return Promise.race([p, aborted]);
  };
  try {
    // lstat: a dangling symlink is an unreadable entry, not a missing file
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await within(lstat(file));
    } catch (e) {
      if (e instanceof SnapshotIncomplete) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ino: 0, at: 0, records: [] };
      throw unreadable();
    }
    if (!st.isFile()) throw unreadable();
    const records: AuditRecord[] = [];
    let at = 0;
    if (st.size > 0) {
      const cutter = lineCutter();
      const stream = createReadStream(file, { start: 0, end: st.size - 1, highWaterMark: chunk });
      stream.on("error", () => undefined); // the failure is seen through the iterator; a late one is not unhandled
      const it = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
      let pos = 0;
      try {
        for (;;) {
          const next = await within(it.next());
          if (next.done) break;
          const data = next.value;
          if (signal?.aborted) throw new SnapshotIncomplete("deadline");
          const nl = data.lastIndexOf(10);
          if (nl !== -1) at = pos + nl + 1;
          let hit = false;
          for (const line of cutter.push(data)) {
            const r = recordOf(line);
            if (r && keep(r)) {
              records.push(r);
              if (limit?.done?.(r)) hit = true;
            }
          }
          pos += data.length;
          if (hit) break; // what is needed is found: the rest of the log is not read
          if (limit?.maxBytes !== undefined && pos > limit.maxBytes) throw new SnapshotIncomplete("bytes");
        }
      } catch (e) {
        if (e instanceof SnapshotIncomplete) throw e;
        throw unreadable();
      } finally {
        stream.destroy();
      }
    }
    return { ino: st.ino, at, records };
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** The most a tail may hold; a log that grew more is snapshotted again, so the lock is held only briefly. */
const TAIL_MAX = 8 * 1024 * 1024;

/**
 * The kept lines written after `snap`, read under the lock: only the bytes after the snapshot. Undefined when the file was
 * replaced or cut below the snapshot, or grew by more than TAIL_MAX: the caller takes a new snapshot. Only inside
 * withAuthLock. `chunk` is for tests.
 */
export function tailAuditLocked(snap: AuditSnapshot, keep: (r: AuditRecord) => boolean, chunk = 64 * 1024): AuditRecord[] | undefined {
  if (!authLockHeld()) throw new Error("tailAuditLocked must run inside withAuthLock");
  const file = auditPath();
  let size: number;
  let ino: number;
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return undefined;
    size = st.size;
    ino = st.ino;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return snap.at === 0 ? [] : undefined;
    throw new StoreError("unreadable", file, "cannot be read");
  }
  if (ino !== snap.ino || size < snap.at || size - snap.at > TAIL_MAX) return undefined;
  const found: AuditRecord[] = [];
  const take = (lines: Iterable<string>) => {
    for (const line of lines) {
      const r = recordOf(line);
      if (r && keep(r)) found.push(r);
    }
  };
  if (size === snap.at) return found;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const cutter = lineCutter();
    let pos = snap.at;
    let left = size - snap.at;
    while (left > 0) {
      const buf = Buffer.allocUnsafe(Math.min(chunk, left)); // a new one each time: the cutter keeps views of it
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      take(cutter.push(buf.subarray(0, n)));
      pos += n;
      left -= n;
    }
    take(cutter.end());
  } catch (e) {
    if (e instanceof StoreError) throw e;
    throw new StoreError("unreadable", file, "cannot be read");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return found;
}

/**
 * Gives every record of the log to `visit`, oldest first, read in chunks. A missing file has none; anything else that
 * cannot be read is a StoreError. Only inside withAuthLock, so the file is not replaced meanwhile. `chunk` is for tests.
 * Only lines that hold `marker` are visited (default: AI account lines).
 */
export function scanAuditLocked(visit: (r: AuditRecord) => void, chunk = 64 * 1024, marker = '"ai-account-'): void {
  if (!authLockHeld()) throw new Error("scanAuditLocked must run inside withAuthLock");
  const file = auditPath();
  const unreadable = () => new StoreError("unreadable", file, "cannot be read");
  let regular: boolean;
  try {
    regular = lstatSync(file).isFile();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw unreadable();
  }
  if (!regular) throw unreadable();
  // lines without the marker are not parsed at all
  const take = (lines: Iterable<string>) => {
    for (const line of lines) {
      if (!line.includes(marker)) continue;
      const r = recordOf(line);
      if (r) visit(r);
    }
  };
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const cutter = lineCutter();
    let pos = 0;
    let n: number;
    do {
      const buf = Buffer.allocUnsafe(chunk); // a new one each time: the cutter keeps views of it
      n = readSync(fd, buf, 0, buf.length, pos);
      take(cutter.push(buf.subarray(0, n)));
      pos += n;
    } while (n > 0);
    take(cutter.end());
  } catch {
    throw unreadable();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The matching records in file order (oldest first). Lines that do not parse are skipped. Throws a StoreError. */
export async function* scanAudit(filter: AuditFilter = {}): AsyncGenerator<AuditRecord> {
  for await (const line of auditLines()) {
    const r = recordOf(line);
    if (!r) continue;
    if (filter.user !== undefined && r.by !== filter.user && r.userId !== filter.user) continue;
    if (filter.action !== undefined && r.action !== filter.action) continue;
    if (filter.actionPrefix !== undefined && !r.action.startsWith(filter.actionPrefix)) continue;
    if (filter.target !== undefined && r.target !== filter.target) continue;
    if (filter.client !== undefined && !clientOf(r)?.toLowerCase().includes(filter.client.toLowerCase())) continue;
    if (filter.from !== undefined || filter.to !== undefined) {
      const t = Date.parse(r.time);
      if (filter.from !== undefined && t < filter.from) continue;
      if (filter.to !== undefined && t > filter.to) continue;
    }
    yield r;
  }
}

// ---- clean-up ----------------------------------------------------------------------------------------

/** How often the server removes old lines: one day. */
export const AUDIT_SWEEP_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PURGE_CHUNK = 64 * 1024;

/**
 * True when the line (without its newline) is one a reader can read and its time is before `before`. Bytes that are
 * not valid UTF-8 never count: the reader would turn them into U+FFFD, but they are not ours to remove.
 */
function oldLine(line: Buffer, before: number, keep: (r: AuditRecord) => boolean): boolean {
  if (!isUtf8(line)) return false;
  const text = line.toString("utf8");
  if (!text.trim()) return false;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return false;
  }
  const parsed = AuditEntrySchema.safeParse(json);
  if (!parsed.success) return false;
  const t = Date.parse(parsed.data.time);
  if (Number.isNaN(t) || t >= before) return false;
  return !keep(auditRecord(parsed.data));
}

interface Piece {
  /** The bytes of the line, with its newline when it has one. */
  bytes: Buffer;
  old: boolean;
}

/**
 * The lines of a file, in order, each with the bytes to keep and whether it is old. `read(buf, pos)` fills `buf` from
 * `pos` and returns the bytes read (0 at the end). A line longer than MAX_LINE is never old, as the reader skips it.
 */
function* purgePieces(
  read: (buf: Buffer, pos: number) => number,
  before: number,
  chunk: number,
  keep: (r: AuditRecord) => boolean,
): Generator<Piece> {
  let parts: Buffer[] = [];
  let size = 0; // bytes of the line so far, without the newline
  let passing = false; // the line is over MAX_LINE: its bytes go out at once
  for (let pos = 0; ; ) {
    const buf = Buffer.allocUnsafe(chunk); // a new one each time: `parts` keeps views of it
    const n = read(buf, pos);
    if (n === 0) break;
    pos += n;
    const data = buf.subarray(0, n);
    for (let start = 0; start < n; ) {
      const nl = data.indexOf(10, start);
      const end = nl === -1 ? n : nl;
      const next = nl === -1 ? n : nl + 1;
      if (!passing && size + (end - start) > MAX_LINE) {
        passing = true;
        for (const p of parts) yield { bytes: p, old: false };
        parts = [];
      }
      if (passing) yield { bytes: data.subarray(start, next), old: false };
      else {
        parts.push(data.subarray(start, next));
        size += end - start;
      }
      if (nl !== -1) {
        if (!passing) {
          const line = Buffer.concat(parts);
          yield { bytes: line, old: oldLine(line.subarray(0, line.length - 1), before, keep) };
        }
        parts = [];
        size = 0;
        passing = false;
      }
      start = next;
    }
  }
  if (parts.length > 0) {
    const line = Buffer.concat(parts); // a last line without a newline
    yield { bytes: line, old: oldLine(line, before, keep) };
  }
}

/**
 * Removes the lines older than `days` days and returns how many. Only a line a reader can read goes; every other byte
 * stays, in order. The file is read in chunks, replaced in one step, and not touched when no line goes; a missing file
 * stays missing. Throws a StoreError. The short lock wait keeps a busy lock from holding the event loop; the caller
 * tries again later. `chunk` is for tests. `keepLocked` runs once, under the lock, and returns the check for lines that
 * stay however old they are (the server passes the Copilot rule: a line whose pending record is still there, #1699).
 */
export function purgeAudit(
  days: number,
  opts: { now?: number; waitMs?: number; chunk?: number; keepLocked?: () => (r: AuditRecord) => boolean } = {},
): number {
  if (!Number.isInteger(days) || days < 1) throw new Error("audit: the days to keep must be a whole number from 1");
  const now = opts.now ?? Date.now();
  const waitMs = opts.waitMs ?? 500;
  const chunk = opts.chunk ?? PURGE_CHUNK;
  const file = auditPath();
  try {
    lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    // anything else is found again under the lock
  }
  const before = now - days * DAY_MS;
  const unreadable = () => new StoreError("unreadable", file, "cannot be read");
  return withAuthLock(() => {
    let fd: number;
    try {
      if (!lstatSync(file).isFile()) throw unreadable();
      fd = openSync(file, "r");
    } catch (e) {
      if (e instanceof StoreError) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw unreadable();
    }
    try {
      try {
        if (!fstatSync(fd).isFile()) throw unreadable();
      } catch {
        throw unreadable();
      }
      const read = (buf: Buffer, pos: number) => {
        try {
          return readSync(fd, buf, 0, buf.length, pos);
        } catch {
          throw unreadable();
        }
      };
      const keep = opts.keepLocked?.() ?? (() => false);
      const pieces = () => purgePieces(read, before, chunk, keep);
      let any = false;
      for (const p of pieces()) {
        if (p.old) {
          any = true;
          break;
        }
      }
      if (!any) return 0;
      const removed: RemovedLine[] = [];
      let replaced = () => {};
      const fill = (write: (bytes: Uint8Array) => void) => {
        let pos = 0;
        for (const p of pieces()) {
          if (p.old) removed.push({ start: pos, end: pos + p.bytes.length });
          else write(p.bytes);
          pos += p.bytes.length;
        }
      };
      replaceFileLocked(file, fill, (tmp) => {
        replaced = auditCleanUp(removed, tmp); // the audit sinks go on at the same line of the new file (#1713)
      });
      replaced();
      return removed.length;
    } finally {
      closeSync(fd);
    }
  }, waitMs);
}

/**
 * The clean-up for the timer. Best effort: never throws. `days` is read on every round. A problem is named in `log`
 * (fixed words: a file name and the kind); the next round tries again.
 */
export function auditSweeper(
  days: () => number,
  log: ((msg: string) => void) | undefined,
  keepLocked?: () => (r: AuditRecord) => boolean,
): () => void {
  return () => {
    try {
      const d = days();
      const n = purgeAudit(d, { keepLocked });
      if (n > 0) log?.(`audit: removed ${n} line(s) older than ${d} days`);
    } catch (e) {
      try {
        log?.(e instanceof StoreError ? `audit: ${basename(e.file)} ${e.kind} (clean-up)` : "audit: audit.jsonl unexpected (clean-up)");
      } catch {
        /* the log itself must not stop the server */
      }
    }
  };
}

/** The last `limit` matches, newest first (by the order of the lines), and whether there were more. */
export async function latestAudit(filter: AuditFilter, limit: number): Promise<{ records: AuditRecord[]; more: boolean }> {
  let kept: AuditRecord[] = [];
  let count = 0;
  for await (const r of scanAudit(filter)) {
    count++;
    kept.push(r);
    if (kept.length >= 2 * limit) kept = kept.slice(-limit);
  }
  return { records: kept.slice(-limit).reverse(), more: count > limit };
}

/** The names of the top-level keys whose values differ, sorted. Names only, never a value. */
export function changedKeys(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => !isDeepStrictEqual(before[k], after[k])).sort(compareCodeUnits);
}
