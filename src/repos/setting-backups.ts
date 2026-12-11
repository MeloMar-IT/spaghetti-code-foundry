import { createHash, randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { authLockHeld, dataHome, readJsonFile, writeJsonFile } from "../auth/store.js";
import { watcherChanges } from "../auth/audit-changes.js";
import { REDACTED, liveRedactor, type Match, type Redactor } from "../credentials/redact.js";
import { ENDPOINT_RULE, credentialHits } from "../skills/credential-scan.js";
import type { ChangeActor } from "./watcher-preview.js";

/**
 * Backups of the changes of stored repository watchers: `setting-backups.json` in the data folder,
 * `{ version: 1, backups: [...] }`, oldest first, at most BACKUPS_MAX. A backup holds the whole stored entry before and after
 * the change, so an undo can put it back exactly. A backup never holds a secret: when a value looks like one, the values are
 * left out (`withheld`) and only the names of the changed options stay; such a backup cannot be undone.
 *
 * A change is written in two steps: the backup first, marked `pending` with the digest of the watcher after the change and a hash
 * of the watcher's real id (`pendingKey`; the backup's own `watcherId` may be "[redacted]"); then the watcher. Right after the
 * watcher write, an empty mark file (`setting-backups.<backup id>.done`) records that it happened. The mark does not depend on
 * what the watcher holds later, so a later write (also by an older version, or one without a backup) cannot hide the change.
 * Every mutation of the watcher file first settles the file, and fails when it cannot: a pending backup with a mark, or whose
 * watcher has the digest, is completed. Any other stays pending and hidden. It is never deleted by a guess, and the cap does not
 * drop it: when the process stopped around the watcher write and the watcher was then changed by something else, nothing tells
 * whether the write happened. The only removal is the writer's own rollback of a failed watcher write.
 * An undo is a backup of its own (`undoOf`). "Undone" is worked out from those, never stored on the original.
 * This module does not import watchers.ts (import cycle); the watchers are read through an `EntryReader`.
 */

export const settingBackupsPath = () => join(dataHome(), "setting-backups.json");
export const BACKUPS_MAX = 200;
export const REASON_MAX = 200;

/** The mark that the watcher write of a pending backup happened. It is empty: it holds no value, so no secret. */
export const committedMarkPath = (id: string) => join(dataHome(), `setting-backups.${id}.done`);

/** The stored entry of a watcher now (undefined when there is none), by its `entryKey`. */
export type EntryReader = (key: string) => unknown;

const Obj = z.record(z.string(), z.unknown());
const BackupSchema = z
  .object({
    id: z.string(),
    at: z.string(),
    by: z.string(),
    actor: z.enum(["person", "setup-agent", "controller"]),
    reason: z.string().optional(),
    kind: z.literal("watcher"),
    action: z.enum(["add", "change", "remove", "undo"]),
    repoId: z.string(),
    watcherId: z.string(),
    before: Obj.nullable(),
    after: Obj.nullable(),
    withheld: z.literal(true).optional(),
    paths: z.array(z.string()).optional(),
    undoOf: z.string().optional(),
    pending: z.literal(true).optional(),
    pendingKey: z.string().optional(),
    pendingDigest: z.string().optional(),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), backups: z.array(BackupSchema) }).strict();

export type SettingBackup = z.infer<typeof BackupSchema>;

export interface BackupMeta {
  by: string;
  actor?: ChangeActor;
  /** As asked for; it is cleaned (and a secret in it replaced) when the backup is made. */
  reason?: string;
  /** For tests: the redactor to check with (default: the stored secrets). */
  redactor?: Redactor;
}

export type SettingBackupErrorCode = "not-found" | "undone" | "withheld" | "stale" | "duplicate" | "invalid";

export class SettingBackupError extends Error {
  constructor(public code: SettingBackupErrorCode, message: string) {
    super(message);
    this.name = "SettingBackupError";
  }
}

export const UNDO_WORDS = {
  "not-found": "no such change",
  stale: "the watcher changed after this change; undo the newer change first",
  undone: "this change was undone already",
  withheld: "this change held a value that looks like a secret, so its values were not kept; change the watcher by hand",
  invalid: "the earlier value is not valid any more; change the watcher by hand",
} as const;
const duplicateWords = (id: string) => `a watcher with the id "${id}" exists already; remove or rename it first`;

const read = (): SettingBackup[] => readJsonFile(settingBackupsPath(), FileSchema, { version: 1 as const, backups: [] }).backups;
const write = (backups: SettingBackup[]) => writeJsonFile(settingBackupsPath(), { version: 1, backups });

/** JSON with sorted keys and no undefined values, so equal values give equal text whatever their key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x ?? null)).join(",")}]`;
  if (typeof v !== "object" || v === null) return JSON.stringify(v) ?? "null";
  const entries = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
}

/** The SHA-256 of a value's canonical text: what a pending backup expects its watcher to be. */
export const digestOf = (v: unknown): string => createHash("sha256").update(canonical(v ?? null)).digest("hex");

const asJson = (v: unknown): unknown => (v === null || v === undefined ? null : JSON.parse(JSON.stringify(v)));

/** The key of a watcher for `EntryReader`: a hash, so a secret in a watcher id is never kept in text. */
export const entryKey = (repoId: string, watcherId: string): string => digestOf([repoId, watcherId]);

/** True when the backup is complete, its write is marked, or its watcher is in the state the write produced. Else it is not known to have happened. */
const isDone = (b: SettingBackup, entryOf: EntryReader): boolean =>
  !b.pending || existsSync(committedMarkPath(b.id)) || digestOf(entryOf(b.pendingKey ?? "")) === b.pendingDigest;

/** Best effort: when this fails the mark is missing, and settling falls back to the digest. */
const markCommitted = (id: string): void => {
  try {
    writeFileSync(committedMarkPath(id), "", { mode: 0o600 });
  } catch {
    // the watcher is saved; the completion that follows records the same
  }
};

/** Removes the mark of a backup that is complete in the file. A mark that stays behind is empty and harmless. */
const removeMark = (id: string): void => {
  try {
    rmSync(committedMarkPath(id), { force: true });
  } catch {
    // nothing more to do
  }
};

/** At most BACKUPS_MAX complete backups, the oldest dropped first. A pending one may be a real change, so it is never dropped. */
const capped = (backups: SettingBackup[]): SettingBackup[] => {
  let extra = backups.filter((b) => !b.pending).length - BACKUPS_MAX;
  return backups.filter((b) => b.pending || extra-- <= 0);
};

const completed = (b: SettingBackup): SettingBackup => {
  const { pending: _p, pendingKey: _k, pendingDigest: _d, ...done } = b;
  return done;
};

export interface BackupFilter {
  repoId?: string;
  watcherId?: string;
  limit?: number;
}

/** The backups that are complete or whose change is known to have happened, oldest first. Reads only. */
export function shownSettingBackups(entryOf: EntryReader): SettingBackup[] {
  return read().filter((b) => isDone(b, entryOf)).map((b) => (b.pending ? completed(b) : b));
}

/**
 * Under the lock: completes the backups whose watcher write is marked or seen in the watcher. The others stay pending and hidden;
 * nothing is deleted. Writes only when something changed, and throws when the file cannot be read or written. `kept` is what the file
 * holds now; `shown` is its complete backups.
 */
export function settleBackups(entryOf: EntryReader): { kept: SettingBackup[]; shown: SettingBackup[] } {
  const all = read();
  const kept = all.map((b) => (b.pending && isDone(b, entryOf) ? completed(b) : b));
  if (JSON.stringify(kept) !== JSON.stringify(all)) {
    write(kept);
    for (const b of kept) if (!b.pending) removeMark(b.id);
  }
  return { kept, shown: kept.filter((b) => !b.pending) };
}

/** The backups, newest first. A missing file is no backups. Throws a StoreError when the file cannot be read. */
export function listSettingBackups(filter: BackupFilter, entryOf: EntryReader): SettingBackup[] {
  const found = shownSettingBackups(entryOf)
    .filter((b) => (filter.repoId === undefined || b.repoId === filter.repoId) && (filter.watcherId === undefined || b.watcherId === filter.watcherId))
    .reverse();
  return filter.limit === undefined ? found : found.slice(0, filter.limit);
}

/** One backup of `backups` by id; throws `not-found`. */
export function findSettingBackup(id: string, backups: readonly SettingBackup[]): SettingBackup {
  const found = backups.find((b) => b.id === id);
  if (!found) throw new SettingBackupError("not-found", UNDO_WORDS["not-found"]);
  return found;
}

/** The places of secrets in the text: stored secrets, and credentials other than a plain connection endpoint. */
function secretSpans(text: string, redactor: Redactor): Match[] {
  const spans: Match[] = redactor.find(text).map((m) => ({ start: m.start, end: m.end }));
  for (const h of credentialHits(text)) if (h.rule !== ENDPOINT_RULE) spans.push({ start: h.start, end: h.end });
  return spans.sort((a, b) => a.start - b.start || a.end - b.end);
}

const hasSecret = (text: string, redactor: Redactor): boolean => text !== "" && secretSpans(text, redactor).length > 0;

/** Option names that name a credential: a value under such a key is a secret even when no store or rule knows it. */
const SENSITIVE_KEY = /pass|secret|token|credential|private|api[_-]?key|authorization/i;

/**
 * True when a string value or an object key anywhere in `values` is, or holds, a secret. A key that names a credential
 * (`password`, `CLIENT_SECRET`) with a text value is a secret with the value, so the pair is checked together.
 */
export function holdsSecret(values: unknown, redactor: Redactor): boolean {
  if (typeof values === "string") return hasSecret(values, redactor);
  if (Array.isArray(values)) return values.some((v) => holdsSecret(v, redactor));
  if (typeof values === "object" && values !== null) {
    return Object.entries(values).some(([k, v]) => hasSecret(k, redactor) || (SENSITIVE_KEY.test(k) && typeof v === "string" && v !== "") || holdsSecret(v, redactor));
  }
  return false;
}

/** The text with every secret replaced by "[redacted]". */
function scrubbed(text: string, redactor: Redactor): string {
  let out = "";
  let at = 0;
  for (const m of secretSpans(text, redactor)) {
    if (m.end <= at) continue;
    out += text.slice(at, Math.max(at, m.start)) + REDACTED;
    at = m.end;
  }
  return out + text.slice(at);
}

/** A reason on one line: control characters become spaces, the ends are trimmed, secrets are replaced. Undefined when nothing is left. */
export function cleanReason(text: string | undefined, redactor: Redactor): string | undefined {
  if (text === undefined) return undefined;
  const one = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim();
  if (!one) return undefined;
  return scrubbed(one, redactor);
}

const clone = (v: object | null): Record<string, unknown> | null => (v === null ? null : (JSON.parse(JSON.stringify(v)) as Record<string, unknown>));

export interface BackupDraft {
  meta: BackupMeta;
  action: SettingBackup["action"];
  repoId: string;
  watcherId: string;
  before: object | null;
  after: object | null;
  undoOf?: string;
  /** The stored watchers before the write, as the lookup the settling needs. */
  entryOf: EntryReader;
}

/** The backup for a draft: the values, or only the changed paths when a value looks like a secret. */
function makeBackup(draft: BackupDraft, at: Date): SettingBackup {
  const redactor = draft.meta.redactor ?? liveRedactor();
  const before = clone(draft.before);
  const after = clone(draft.after);
  const reason = cleanReason(draft.meta.reason, redactor);
  const head = {
    id: randomUUID(), at: at.toISOString(), by: draft.meta.by, actor: draft.meta.actor ?? "person",
    ...(reason ? { reason } : {}), kind: "watcher" as const, action: draft.action, repoId: draft.repoId,
  };
  const tail = draft.undoOf ? { undoOf: draft.undoOf } : {};
  if (!holdsSecret([before, after, draft.watcherId], redactor)) return { ...head, watcherId: draft.watcherId, before, after, ...tail };
  const paths = watcherChanges(before ?? {}, after ?? {}).map((c) => c.path).map((p) => (hasSecret(p, redactor) ? REDACTED : p));
  const watcherId = hasSecret(draft.watcherId, redactor) ? REDACTED : draft.watcherId;
  return { ...head, watcherId, before: null, after: null, withheld: true, paths, ...tail };
}

/**
 * Saves a backup of a change, then runs `writeWatchers`, inside the auth lock. Step 1 writes the backup marked pending, with the
 * digest of the watcher it expects (the `after`, also for a withheld backup). Step 2 is the watcher write, then its mark. Step 3
 * completes the backup, applies the cap and removes the mark. When step 2 throws, the old list is written back; if that fails too, the pending backup stays
 * hidden (it has no mark and the watcher does not have its digest), and nothing shows or undoes a change that did not happen.
 */
export function withBackupLocked<T>(draft: BackupDraft, writeWatchers: () => T, now: Date = new Date()): { result: T; backup: SettingBackup } {
  if (!authLockHeld()) throw new Error("withBackupLocked must run inside withAuthLock");
  const { kept: old } = settleBackups(draft.entryOf);
  const pending: SettingBackup = {
    ...makeBackup(draft, now), pending: true, pendingKey: entryKey(draft.repoId, draft.watcherId), pendingDigest: digestOf(draft.after),
  };
  write([...old, pending]);
  let result: T;
  try {
    result = writeWatchers();
  } catch (e) {
    try {
      write(old);
    } catch {
      // the pending backup stays, hidden: it has no mark and its watcher does not have its digest
    }
    throw e;
  }
  markCommitted(pending.id);
  const done = completed(pending);
  try {
    write(capped([...old, done]));
    removeMark(pending.id);
  } catch {
    // the watcher is saved: the backup stays pending with its mark, and the next change of a watcher completes it first
  }
  return { result, backup: done };
}

export interface UndoPlan<T> {
  /** The whole watcher list after the undo. */
  next: T[];
  /** The stored entry now (before the undo), or null when there is none. */
  replaced: T | null;
  /** The entry the undo puts back, or null when it removes the watcher. */
  restored: T | null;
}

/**
 * What undoing backup `b` does to the list `all`, or the SettingBackupError that refuses it. Pure. `history` is every shown backup
 * (to tell an undone change), `parse` reads an old value (undefined when it is not valid) and `taken` holds ids used elsewhere.
 */
export function planUndo<T extends { id: string; repoId: string }>(
  all: readonly T[], b: SettingBackup, history: readonly SettingBackup[], parse: (v: unknown) => T | undefined, taken: readonly string[],
): UndoPlan<T> {
  if (b.withheld) throw new SettingBackupError("withheld", UNDO_WORDS.withheld);
  const at = all.findIndex((w) => w.id === b.watcherId && w.repoId === b.repoId);
  const current = at < 0 ? null : asJson(all[at]);
  if (history.some((u) => u.undoOf === b.id && !u.withheld && isDeepStrictEqual(asJson(u.after), current))) throw new SettingBackupError("undone", UNDO_WORDS.undone);
  if (!isDeepStrictEqual(current, asJson(b.after))) throw new SettingBackupError("stale", UNDO_WORDS.stale);
  const replaced = at < 0 ? null : all[at]!;
  if (b.before === null) return { next: all.filter((_, i) => i !== at), replaced, restored: null };
  const restored = parse(b.before);
  if (!restored || restored.id !== b.watcherId || restored.repoId !== b.repoId) throw new SettingBackupError("invalid", UNDO_WORDS.invalid);
  if (at < 0 && (all.some((w) => w.id === restored.id) || taken.includes(restored.id))) throw new SettingBackupError("duplicate", duplicateWords(restored.id));
  const next = [...all];
  if (at < 0) next.push(restored);
  else next[at] = restored;
  return { next, replaced, restored };
}
