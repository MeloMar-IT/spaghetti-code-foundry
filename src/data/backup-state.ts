/**
 * The record of the scheduled backups (#1045), `<data>/backup-state.json`: the last backup, the last restore drill, and
 * the backup files this install made. Only files in this list are ever deleted. A file that cannot be read counts as
 * empty, so a damaged record never leads to a deletion or to an incident that ends by itself.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const BACKUP_STATE_FILE = "backup-state.json";
const MAX_FILES = 1000;

export interface BackupRun {
  at: string;
  ok: boolean;
  folder: string;
  /** Why it failed, in one line without secrets. */
  why?: string;
}
export interface DrillRun {
  at: string;
  ok: boolean;
  /** The name of the backup that was tried. */
  name: string;
  why?: string;
  /** The first failed drill since the last one that passed. */
  failedSince?: string;
}
export interface BackupFile {
  folder: string;
  name: string;
  bytes: number;
  at: string;
}
export interface BackupState {
  version: 1;
  files: BackupFile[];
  backup?: BackupRun;
  /** When the last backup that worked was made. */
  lastOk?: string;
  drill?: DrillRun;
}

export const backupStateFile = (home: string): string => join(home, BACKUP_STATE_FILE);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const optional = (v: unknown) => v === undefined || typeof v === "string";

const isFile = (v: unknown): v is BackupFile => isObject(v) && typeof v.folder === "string" && typeof v.name === "string" && Number.isSafeInteger(v.bytes) && isTime(v.at);
const isBackup = (v: unknown): v is BackupRun => isObject(v) && isTime(v.at) && typeof v.ok === "boolean" && typeof v.folder === "string" && optional(v.why);
const isDrill = (v: unknown): v is DrillRun => isObject(v) && isTime(v.at) && typeof v.ok === "boolean" && typeof v.name === "string" && optional(v.why) && (v.failedSince === undefined || isTime(v.failedSince));

/** The record; undefined when there is a file that cannot be read. */
function read(file: string): BackupState | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { version: 1, files: [] } : undefined;
  }
  try {
    const v: unknown = JSON.parse(text);
    if (!isObject(v) || v.version !== 1 || !Array.isArray(v.files)) return undefined;
    return {
      version: 1,
      files: v.files.filter(isFile),
      ...(isBackup(v.backup) ? { backup: v.backup } : {}),
      ...(isTime(v.lastOk) ? { lastOk: v.lastOk } : {}),
      ...(isDrill(v.drill) ? { drill: v.drill } : {}),
    };
  } catch {
    return undefined;
  }
}

export const readBackupState = (file: string): BackupState => read(file) ?? { version: 1, files: [] };

export function saveBackupState(file: string, state: BackupState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ ...state, files: state.files.slice(-MAX_FILES) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** For the incident check: the failing drill, `{}` while it passes (or none ran), undefined when the record cannot be read. */
export function drillState(file: string): { since?: string; why?: string } | undefined {
  const state = read(file);
  if (!state) return undefined;
  const d = state.drill;
  return d && !d.ok ? { since: d.failedSince ?? d.at, ...(d.why ? { why: d.why } : {}) } : {};
}

export interface BackupStatus {
  backup?: { at: string; ok: boolean; why?: string };
  /** The last backup that worked. */
  lastOk?: string;
  drill?: { at: string; ok: boolean; why?: string };
}

/** What the Today page shows: times, passed or not, and why. Undefined while no backup folder is set. */
export function backupStatus(home: string, s: { folder?: string }): BackupStatus | undefined {
  if (!s.folder) return undefined;
  const { backup, lastOk, drill } = readBackupState(backupStateFile(home));
  const shown = (r: { at: string; ok: boolean; why?: string }) => ({ at: r.at, ok: r.ok, ...(r.why ? { why: r.why } : {}) });
  return { ...(backup ? { backup: shown(backup) } : {}), ...(lastOk ? { lastOk } : {}), ...(drill ? { drill: shown(drill) } : {}) };
}
