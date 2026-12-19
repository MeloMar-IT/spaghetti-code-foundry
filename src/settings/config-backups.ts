import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { maskedPath } from "../auth/audit-changes.js";
import { authLockHeld, dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "../auth/store.js";
import { configVersion, readConfigText, STALE_CONFIG, storedConfigTree, type StoredKeyOps } from "../config.js";
import { liveRedactor, REDACTED, type Redactor } from "../credentials/redact.js";
import { releaseLock } from "../home-migrate.js";
import { cleanReason, holdsSecret, SettingBackupError } from "../repos/setting-backups.js";

/**
 * Backups of the changes of `config.yaml`: `config-backups.json` in the data folder, `{ version: 1, backups: [...] }`, oldest
 * first, at most CONFIG_BACKUPS_MAX complete ones. A backup holds only the changed settings with their values before and after.
 * It never holds a secret: a value that is masked or looks like one is left out (`withheld`), and such a backup cannot be undone.
 *
 * A key that was removed from or added to the file while its effective value stayed the same (a stored default) is a change with
 * `stored`. On disk `stored` is a marker as the first part of `path`, not a new field: an older version refuses unknown fields,
 * and would then read no history and save no settings. It reads the marker as a setting that does not exist, so its undo of such
 * a change is refused or changes nothing.
 *
 * As for watchers (repos/setting-backups.ts), a change is written in two steps: the backup first, marked `pending` with the digest
 * of the new file, then `config.yaml`, then an empty mark file. A pending backup counts when it has a mark or its digest matches the
 * file. The next write decides an interrupted one for good (see `settle`). It is never deleted by a guess; the only removal is
 * the rollback when the write of `config.yaml` itself failed.
 */

export const configBackupsPath = () => join(dataHome(), "config-backups.json");
export const CONFIG_BACKUPS_MAX = 200;
export const configMarkPath = (id: string) => join(dataHome(), `config-backups.${id}.done`);

export const CONFIG_BACKUP_FAILED = "the settings were not saved: the backup of the change cannot be written; see the server log";

export const CONFIG_UNDO_WORDS = {
  "not-found": "no such change",
  stale: "the settings changed after this change; undo the newer change first",
  undone: "this change was undone already",
  withheld: "this change held a value that looks like a secret, so its values were not kept; change the setting by hand",
} as const;

/** `config.yaml` is no longer the text the change was built on. */
export class ConfigMovedError extends Error {
  constructor() {
    super(STALE_CONFIG);
    this.name = "ConfigMovedError";
  }
}

/** True when the backup file itself cannot be read or written. */
export const isConfigBackupError = (e: unknown): e is StoreError => e instanceof StoreError && e.file === configBackupsPath();

const ChangeSchema = z
  .object({ path: z.array(z.string()), before: z.unknown().optional(), after: z.unknown().optional(), withheld: z.literal(true).optional() })
  .strict();
const BackupSchema = z
  .object({
    id: z.string(),
    at: z.string(),
    by: z.string(),
    reason: z.string().optional(),
    kind: z.literal("config"),
    source: z.enum(["settings", "agent-roles", "onboarding"]),
    action: z.enum(["change", "reset", "undo"]),
    changes: z.array(ChangeSchema),
    withheld: z.literal(true).optional(),
    undoOf: z.string().optional(),
    pending: z.literal(true).optional(),
    pendingDigest: z.string().optional(),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), backups: z.array(BackupSchema) }).strict();

type FileChange = z.infer<typeof ChangeSchema>;
export type ConfigChange = FileChange & { stored?: "removed" | "added" };
export type ConfigBackup = Omit<z.infer<typeof BackupSchema>, "changes"> & { changes: ConfigChange[] };

const STORED_MARKS = { removed: "(stored-removed)", added: "(stored-added)" } as const;

const toFile = ({ stored, ...c }: ConfigChange): FileChange => (stored ? { ...c, path: [STORED_MARKS[stored], ...c.path] } : c);

function fromFile(c: FileChange): ConfigChange {
  const stored = (["removed", "added"] as const).find((k) => c.path[0] === STORED_MARKS[k]);
  return stored ? { ...c, path: c.path.slice(1), stored } : c;
}

export interface ConfigBackupMeta {
  by: string;
  /** As asked for; it is cleaned (and a secret in it replaced) when the backup is made. */
  reason?: string;
  /** For tests: the redactor to check with (default: the stored secrets). */
  redactor?: Redactor;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const asJson = (v: unknown): unknown => (v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as unknown));

function walk(before: unknown, after: unknown, path: string[], out: ConfigChange[]): void {
  if (isObj(before) && isObj(after)) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) walk(own(before, k), own(after, k), [...path, k], out);
    return;
  }
  if (isDeepStrictEqual(before, after)) return;
  out.push({ path, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
}

/** Whether `path` is `head` or lies inside it. */
const startsWith = (path: string[], head: string[]): boolean => head.length <= path.length && head.every((k, i) => path[i] === k);

/** A key that is on one side of the file only: a change, unless the effective changes already say it. */
function oneSide(value: unknown, path: string[], stored: "removed" | "added", effective: ConfigChange[], out: ConfigChange[]): void {
  if (effective.some((e) => startsWith(path, e.path))) return;
  if (!effective.some((e) => startsWith(e.path, path))) {
    out.push({ path, ...(stored === "removed" ? { before: asJson(value) } : { after: asJson(value) }), stored });
    return;
  }
  if (isObj(value)) for (const [k, v] of Object.entries(value)) oneSide(v, [...path, k], stored, effective, out);
}

function walkStored(before: Obj, after: Obj, path: string[], effective: ConfigChange[], out: ConfigChange[]): void {
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const at = [...path, k];
    const b = own(before, k);
    const a = own(after, k);
    if (!Object.hasOwn(after, k)) oneSide(b, at, "removed", effective, out);
    else if (!Object.hasOwn(before, k)) oneSide(a, at, "added", effective, out);
    else if (isObj(b) && isObj(a)) walkStored(b, a, at, effective, out);
  }
}

/** The keys removed from or added to the file (`before` and `after` are its mappings) that no change in `effective` covers. */
export function storedKeyChanges(before: Obj, after: Obj, effective: ConfigChange[]): ConfigChange[] {
  const out: ConfigChange[] = [];
  walkStored(before, after, [], effective, out);
  return out;
}

const byPath = (a: ConfigChange, b: ConfigChange) => {
  const x = a.path.join("\u0000");
  const y = b.path.join("\u0000");
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * The changed settings of two parsed configs. A key is walked into only when both sides are mappings: a key on one side only is
 * one change with its whole value, and a list is one value. `before` or `after` is absent when the setting is not set.
 */
export function configChangesToKeep(before: object, after: object): ConfigChange[] {
  const out: ConfigChange[] = [];
  walk(asJson(before), asJson(after), [], out);
  return out.sort(byPath);
}

/** True when the value at this path, or anything inside it, may not be kept: a masked path, a credential key or a secret. */
export function mustWithhold(path: string[], value: unknown, redactor: Redactor): boolean {
  if (maskedPath(path) || path.some((s) => holdsSecret(s, redactor))) return true;
  const key = path.at(-1);
  if (key !== undefined && value !== undefined && holdsSecret({ [key]: value }, redactor)) return true;
  if (Array.isArray(value)) return value.some((v) => mustWithhold(path, v, redactor));
  return isObj(value) && Object.entries(value).some(([k, v]) => mustWithhold([...path, k], v, redactor));
}

function kept(changes: ConfigChange[], redactor: Redactor): ConfigChange[] {
  return changes.map((c) => {
    if (!mustWithhold(c.path, c.before, redactor) && !mustWithhold(c.path, c.after, redactor)) return c;
    return { path: c.path.map((s) => (holdsSecret(s, redactor) ? REDACTED : s)), withheld: true as const, ...(c.stored ? { stored: c.stored } : {}) };
  });
}

const read = (): ConfigBackup[] =>
  readJsonFile(configBackupsPath(), FileSchema, { version: 1 as const, backups: [] }).backups.map((b) => ({ ...b, changes: b.changes.map((c) => fromFile(c)) }));
const save = (backups: ConfigBackup[]) =>
  writeJsonFile(configBackupsPath(), { version: 1, backups: backups.map((b) => ({ ...b, changes: b.changes.map((c) => toFile(c)) })) });

const isDone = (b: ConfigBackup, digestNow: string): boolean => !b.pending || existsSync(configMarkPath(b.id)) || b.pendingDigest === digestNow;

const completed = (b: ConfigBackup): ConfigBackup => {
  const { pending: _p, pendingDigest: _d, ...done } = b;
  return done;
};

/** At most CONFIG_BACKUPS_MAX complete backups, the oldest dropped first. A pending one may be a real change, so it stays. */
const capped = (backups: ConfigBackup[]): ConfigBackup[] => {
  let extra = backups.filter((b) => !b.pending).length - CONFIG_BACKUPS_MAX;
  return backups.filter((b) => b.pending || extra-- <= 0);
};

const removeMark = (id: string): void => {
  try {
    rmSync(configMarkPath(id), { force: true });
  } catch {
    // an empty mark that stays behind is harmless
  }
};

/**
 * A pending backup, decided for good before the next write: completed when it is marked or the file holds its result. Else it
 * loses its digest and stays hidden, so that a later save that happens to give the same text cannot complete it.
 */
function decided(b: ConfigBackup, digestNow: string): ConfigBackup {
  if (isDone(b, digestNow)) return completed(b);
  const { pendingDigest: _d, ...interrupted } = b;
  return interrupted;
}

/** Under the lock, before every write: decides every pending backup from the file as it is now. Deletes nothing. */
function settle(textNow: string): ConfigBackup[] {
  const all = read();
  const digest = configVersion(textNow);
  const next = all.map((b) => (b.pending ? decided(b, digest) : b));
  if (JSON.stringify(next) !== JSON.stringify(all)) {
    save(next);
    for (const b of next) if (!b.pending) removeMark(b.id);
  }
  return next;
}

export interface SettingsWrite {
  meta: ConfigBackupMeta;
  action: ConfigBackup["action"];
  source: ConfigBackup["source"];
  undoOf?: string;
  /** The parsed config before and after. */
  before: object;
  after: object;
  /** The text of `config.yaml` the change was built on, and the text `write` puts there. */
  currentText: string;
  nextText: string;
  write: () => void;
  /** Runs under the lock before anything is written; a throw stops the save. */
  beforeWrite?: () => void;
  /** Runs under the lock after `config.yaml` and its backup are written; a throw keeps both. */
  afterWrite?: () => void;
}

/**
 * Writes `config.yaml` (through `w.write`) with a backup of the change. The caller holds the auth lock. Returns the backup,
 * or undefined when nothing changed in effect or in the file. Throws ConfigMovedError when the file is not `currentText` any more, and a
 * StoreError of the backup file (see isConfigBackupError) when the backup cannot be written; then nothing was saved.
 */
export function writeSettingsFileLocked(w: SettingsWrite, now: Date = new Date()): ConfigBackup | undefined {
  if (!authLockHeld()) throw new Error("writeSettingsFileLocked must run inside withAuthLock");
  if (readConfigText() !== w.currentText) throw new ConfigMovedError();
  w.beforeWrite?.();
  const old = settle(w.currentText);
  const effective = configChangesToKeep(w.before, w.after);
  const found = [...effective, ...storedKeyChanges(storedConfigTree(w.currentText), storedConfigTree(w.nextText), effective)].sort(byPath);
  let backup: ConfigBackup | undefined;
  if (found.length) {
    const redactor = w.meta.redactor ?? liveRedactor();
    const changes = kept(found, redactor);
    const reason = cleanReason(w.meta.reason, redactor);
    backup = {
      id: randomUUID(), at: now.toISOString(), by: w.meta.by, ...(reason ? { reason } : {}), kind: "config", source: w.source, action: w.action, changes,
      ...(changes.some((c) => c.withheld) ? { withheld: true as const } : {}), ...(w.undoOf ? { undoOf: w.undoOf } : {}),
    };
    save([...old, { ...backup, pending: true, pendingDigest: configVersion(w.nextText) }]);
  }
  try {
    w.write();
  } catch (e) {
    if (backup) {
      try {
        save(old);
      } catch {
        // the pending backup stays, hidden: it has no mark and the file does not have its digest
      }
    }
    throw e;
  }
  if (backup) {
    // best effort from here: config.yaml is written, so the backup is never removed again
    try {
      writeFileSync(configMarkPath(backup.id), "", { mode: 0o600 });
    } catch {
      // without the mark, settling falls back to the digest
    }
    try {
      save(capped([...old, backup]));
      removeMark(backup.id);
    } catch {
      // the backup stays pending with its mark; the next write completes it first
    }
  }
  w.afterWrite?.();
  return backup;
}

/** writeSettingsFileLocked under the auth lock. A lock that cannot be released after the save is not an error. */
export function writeSettingsFile(w: SettingsWrite): ConfigBackup | undefined {
  let out: { backup: ConfigBackup | undefined } | undefined;
  try {
    withAuthLock(() => {
      out = { backup: writeSettingsFileLocked(w) };
    });
  } catch (e) {
    if (!out) throw e;
    try {
      releaseLock(join(dataHome(), "auth.lock"));
    } catch {
      // the lock stays; a later save waits for it like for any busy lock
    }
  }
  return out!.backup;
}

/** The backups that are complete or whose change is known to have happened, oldest first. Reads only. */
export function shownConfigBackups(): ConfigBackup[] {
  const digest = configVersion(readConfigText());
  return read().filter((b) => isDone(b, digest)).map((b) => (b.pending ? completed(b) : b));
}

/** The backups, newest first. Throws a StoreError when the file cannot be read. */
export function listConfigBackups(limit?: number): ConfigBackup[] {
  const found = shownConfigBackups().reverse();
  return limit === undefined ? found : found.slice(0, limit);
}

export function findConfigBackup(id: string, backups: readonly ConfigBackup[]): ConfigBackup {
  const found = backups.find((b) => b.id === id);
  if (!found) throw new SettingBackupError("not-found", CONFIG_UNDO_WORDS["not-found"]);
  return found;
}

const valueAt = (root: unknown, path: string[]): unknown => path.reduce<unknown>((at, k) => (isObj(at) ? own(at, k) : undefined), root);

/** Sets (or, for undefined, removes) the value at `path`; defineProperty so that no key can reach a prototype. */
function setAt(root: Obj, path: string[], value: unknown): void {
  const put = (o: Obj, k: string, v: unknown) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  let at = root;
  for (const k of path.slice(0, -1)) {
    let next = own(at, k);
    if (!isObj(next)) {
      if (value === undefined) return;
      next = {};
      put(at, k, next);
    }
    at = next as Obj;
  }
  const last = path.at(-1);
  if (last === undefined) return;
  if (value === undefined) delete at[last];
  else put(at, last, value);
}

/**
 * The config with the changes of `backup` set back, or the SettingBackupError that refuses it: withheld, then undone, then
 * stale. Pure: `current` is not changed. `history` is every shown backup (to tell an undone change). `storedNow` is the mapping
 * of the file, which a `stored` change is checked against; its key is put back or dropped by storedKeysOfUndo, not here.
 */
export function planConfigUndo(current: object, backup: ConfigBackup, history: readonly ConfigBackup[], storedNow: object): Obj {
  if (backup.withheld) throw new SettingBackupError("withheld", CONFIG_UNDO_WORDS.withheld);
  const now = asJson(current) as Obj;
  // a removed key has no `after`: it holds while the file does not have the key
  const holds = (c: ConfigChange) => isDeepStrictEqual(valueAt(c.stored ? asJson(storedNow) : now, c.path), c.after);
  if (history.some((u) => u.undoOf === backup.id && !u.withheld && u.changes.every(holds))) throw new SettingBackupError("undone", CONFIG_UNDO_WORDS.undone);
  if (!backup.changes.every(holds)) throw new SettingBackupError("stale", CONFIG_UNDO_WORDS.stale);
  for (const c of backup.changes) if (!c.stored) setAt(now, c.path, asJson(c.before));
  return now;
}

/** The keys an undo of `backup` puts back into the file or drops from it. */
export function storedKeysOfUndo(backup: ConfigBackup): StoredKeyOps {
  return {
    put: backup.changes.filter((c) => c.stored === "removed" && !c.withheld).map((c) => ({ path: c.path, value: asJson(c.before) })),
    drop: backup.changes.filter((c) => c.stored === "added" && !c.withheld).map((c) => c.path),
  };
}
