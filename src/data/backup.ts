/**
 * Scheduled backups (#1045): the export bundle, written to a folder the owner chose, without draining the queue (see
 * backup-snapshot.ts), and the weekly restore drill, which runs the import of the newest backup as a dry run against a
 * temporary folder. Nothing here writes into the data folder except its own record. Of the old backups only files in
 * that record are deleted, and only while they are still what was written.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { redactText } from "../credentials/redact.js";
import { recoverHeldRunCopies, unrestoredText } from "../engine/running.js";
import { pidAlive } from "../home-migrate.js";
import { BundleError, writeBundle, type BundleResult } from "./bundle.js";
import { backupStateFile, readBackupState, saveBackupState, type BackupFile, type BackupState, type DrillRun } from "./backup-state.js";
import { snapshotData, type SnapshotOptions } from "./backup-snapshot.js";
import { checkPassphrase } from "./crypt.js";
import { importBundle, ImportError } from "./import.js";
import { ensureInstall } from "./install.js";
import { thisMachine, type Machine } from "./machine.js";
import { printable, type Manifest } from "./manifest.js";
import { gatherRedoList } from "./redo-gather.js";
import { DEFAULT_SELECTION, readSelection, SELECTION_FILE, SelectionError } from "./selection.js";

export interface BackupSettings {
  folder?: string;
  every_hours: number;
  keep: number;
  passphrase_file?: string;
}

export interface BackupOptions {
  home: string;
  settings: BackupSettings;
  now: number;
  runsDir?: string;
  signal?: AbortSignal;
  /** For tests. */
  machine?: Machine;
  foundry?: Manifest["foundry"];
  afterCopy?: SnapshotOptions["afterCopy"];
}

const NAME = /^scf-backup-[0-9a-f]{8}-\d{8}T\d{6}Z\.tar(\.enc)?$/;
const PASSPHRASE_BYTES = 8 * 1024;

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** One line for the record, the log and the pages: no control characters, secrets removed. */
export function reasonText(e: unknown): string {
  let text: string;
  if (e instanceof BundleError || e instanceof ImportError) text = [e.message, ...e.problems.slice(0, 3)].join("; ");
  else if (e instanceof SelectionError) text = `the saved choice cannot be used: ${e.message}`;
  else text = codeOf(e) ? `a file or folder could not be used (${codeOf(e)})` : (e as Error).message;
  return redactText(printable(text)).slice(0, 300);
}

/** The real backup folder. It is never made: a disk that is not there must not become a folder on this one. */
function backupFolder(folder: string, home: string): string {
  let real: string;
  try {
    real = realpathSync(folder);
    if (!statSync(real).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new BundleError("the backup folder is not there");
  }
  if (inside(real, home)) throw new BundleError("the backup folder is inside the data folder");
  return real;
}

/** The first line of the owner's passphrase file. No message holds it. */
function passphraseOf(file: string, home: string, folder: string): string {
  let text: string;
  try {
    const real = realpathSync(file);
    if (inside(real, home) || inside(real, folder)) throw new BundleError("the passphrase file must be outside the data folder and the backup folder");
    const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > PASSPHRASE_BYTES) throw new BundleError("the passphrase file is not a small file");
      if (st.mode & 0o077) throw new BundleError("others can read the passphrase file: run chmod 600 on it");
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof BundleError) throw e;
    throw new BundleError(`the passphrase file cannot be read (${codeOf(e) ?? "error"})`);
  }
  const line = text.split("\n", 1)[0]!.replace(/\r$/, "");
  try {
    checkPassphrase(line);
  } catch (e) {
    throw new BundleError((e as Error).message);
  }
  return line;
}

/** Copies and half-written bundles that a stopped server left behind. One backup runs at a time. */
function removeLeftovers(home: string, folder: string): void {
  const dead = (pid: string) => Number(pid) === process.pid || !pidAlive(Number(pid));
  const prefix = `${basename(home)}.backup-snapshot-`;
  for (const name of readdirSync(dirname(home))) {
    if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)) && dead(name.slice(prefix.length))) rmSync(join(dirname(home), name), { recursive: true, force: true });
  }
  for (const name of readdirSync(folder)) {
    const tmp = /^(.+)\.(\d+)\.tmp$/.exec(name);
    if (tmp && NAME.test(tmp[1]!) && dead(tmp[2]!)) rmSync(join(folder, name), { force: true });
  }
}

const stampOf = (now: number) => new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

async function write(o: BackupOptions, home: string, folder: string): Promise<BundleResult> {
  const passphrase = o.settings.passphrase_file ? passphraseOf(o.settings.passphrase_file, home, folder) : undefined;
  const selection = readSelection(join(home, SELECTION_FILE)) ?? DEFAULT_SELECTION;
  removeLeftovers(home, folder);
  // a run record that a cut-off write left damaged is restored before it is copied (#1653)
  const { failed, unreadable } = recoverHeldRunCopies(home);
  if (failed.length > 0 || unreadable.length > 0) throw new BundleError(unrestoredText(failed, unreadable));
  const id = (ensureInstall(home)?.id ?? "").replace(/[^0-9a-f]/g, "").slice(0, 8).padEnd(8, "0");
  const out = join(folder, `scf-backup-${id}-${stampOf(o.now)}.tar${passphrase ? ".enc" : ""}`);
  if (existsSync(out)) throw new BundleError("a backup of this second is there already");
  // beside the data folder, never in the backup folder: it is as private as the data it copies
  const copy = `${home}.backup-snapshot-${process.pid}`;
  await mkdir(copy, { mode: 0o700 });
  try {
    const snapshot = await snapshotData({ home, to: copy, selection, secrets: passphrase !== undefined, now: o.now, signal: o.signal, afterCopy: o.afterCopy });
    // a redo list that cannot be made does not stop a backup: the import then makes one from the data
    const redo = await gatherRedoList(home, o.machine ?? thisMachine()).catch(() => undefined);
    return await writeBundle({
      home: copy, sourceHome: home, out, selection, stateIncluded: selection.state, now: o.now, passphrase, snapshot, redo,
      runsDir: o.runsDir, foundry: o.foundry, signal: o.signal,
    });
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

/** Deletes the oldest backups of `folder` beyond `keep`: only recorded files that still have the recorded size. */
export function prune(files: BackupFile[], folder: string, keep: number): BackupFile[] {
  const there = files.filter((f) => {
    if (f.folder !== folder) return false;
    if (!NAME.test(f.name)) return false;
    try {
      const st = lstatSync(join(folder, f.name));
      return st.isFile() && st.size === f.bytes;
    } catch {
      return false;
    }
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const stay = there.slice(0, keep);
  for (const f of there.slice(keep)) {
    try {
      rmSync(join(folder, f.name));
    } catch {
      stay.push(f); // it is tried again after the next backup
    }
  }
  return [...files.filter((f) => f.folder !== folder), ...stay.reverse()];
}

/** Makes one backup and records how it went. Never throws for a failed backup. */
export async function runBackup(o: BackupOptions): Promise<BackupState> {
  const setting = o.settings.folder!;
  const file = backupStateFile(o.home);
  const at = new Date(o.now).toISOString();
  try {
    const home = realpathSync(resolve(o.home));
    const folder = backupFolder(setting, home);
    const result = await write(o, home, folder);
    const state = readBackupState(file);
    const made = { folder, name: basename(result.file), bytes: result.bytes, at };
    const next: BackupState = { ...state, backup: { at, ok: true, folder: setting }, lastOk: at, files: prune([...state.files, made], folder, o.settings.keep) };
    saveBackupState(file, next);
    return next;
  } catch (e) {
    if (o.signal?.aborted) return readBackupState(file); // stopped, not failed
    const next: BackupState = { ...readBackupState(file), backup: { at, ok: false, folder: setting, why: reasonText(e) } };
    saveBackupState(file, next);
    return next;
  }
}

/** The newest backup this install recorded in the folder of the settings. */
export function newestBackup(state: BackupState, folder: string): BackupFile | undefined {
  let real = folder;
  try {
    real = realpathSync(folder);
  } catch {
    // the folder is not there: the drill says so
  }
  return state.files.filter((f) => f.folder === real).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
}

/**
 * The restore drill: the manifest check and the dry run of the import of the newest backup, with a temporary folder as
 * the data folder. A dry run writes nothing, so no secret of an encrypted backup reaches the disk.
 */
export async function runDrill(o: Pick<BackupOptions, "home" | "settings" | "now" | "signal"> & { version?: string }): Promise<BackupState> {
  const file = backupStateFile(o.home);
  const newest = newestBackup(readBackupState(file), o.settings.folder!);
  if (!newest) return readBackupState(file);
  const at = new Date(o.now).toISOString();
  let why: string | undefined;
  let temp: string | undefined;
  try {
    const home = realpathSync(resolve(o.home));
    const folder = backupFolder(o.settings.folder!, home);
    const bundle = join(folder, newest.name);
    if (!existsSync(bundle)) throw new ImportError("the newest backup is not in the backup folder");
    const passphrase = o.settings.passphrase_file && newest.name.endsWith(".enc") ? passphraseOf(o.settings.passphrase_file, home, folder) : undefined;
    temp = await mkdtemp(join(tmpdir(), "scf-restore-drill-"));
    const target = join(temp, "data");
    if (inside(realpathSync(temp), home)) throw new ImportError("the temporary folder is inside the data folder");
    await importBundle({ bundle, home: target, passphrase, dryRun: true, version: o.version, now: o.now, signal: o.signal });
  } catch (e) {
    why = reasonText(e);
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
  const state = readBackupState(file);
  if (o.signal?.aborted) return state;
  const before = state.drill;
  const drill: DrillRun = {
    at, ok: why === undefined, name: newest.name,
    ...(why === undefined ? {} : { why, failedSince: before && !before.ok ? (before.failedSince ?? before.at) : at }),
  };
  const next = { ...state, drill };
  saveBackupState(file, next);
  return next;
}
