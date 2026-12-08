/** When a backup and a restore drill are due (#1045). */
import { newestBackup, runBackup, runDrill, type BackupOptions, type BackupSettings } from "./backup.js";
import { backupStateFile, readBackupState, type BackupState } from "./backup-state.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const DRILL_EVERY_MS = 7 * DAY;

/** A time in the future (a clock that was set back) counts as long ago. */
const age = (at: string, now: number) => {
  const ms = now - Date.parse(at);
  return ms < 0 ? Infinity : ms;
};

export function backupDue(state: BackupState, s: BackupSettings, now: number): boolean {
  if (!s.folder) return false;
  const last = state.backup;
  if (!last || last.folder !== s.folder) return true;
  const every = s.every_hours * HOUR;
  return age(last.at, now) >= (last.ok ? every : Math.min(HOUR, every));
}

/** Once a week. After a failed drill also a day later, as soon as there is a newer backup to try. */
export function drillDue(state: BackupState, s: BackupSettings, now: number): boolean {
  if (!s.folder) return false;
  const newest = newestBackup(state, s.folder);
  if (!newest) return false;
  const last = state.drill;
  if (!last || age(last.at, now) >= DRILL_EVERY_MS) return true;
  return !last.ok && newest.name !== last.name && age(last.at, now) >= DAY;
}

/** What is due now: first the backup, then the drill. */
export async function backupTick(o: BackupOptions & { version?: string; log: (line: string) => void }): Promise<void> {
  if (!o.settings.folder) return;
  const file = backupStateFile(o.home);
  if (backupDue(readBackupState(file), o.settings, o.now)) {
    const done = (await runBackup(o)).backup;
    if (done && !o.signal?.aborted) o.log(done.ok ? "the scheduled backup is made" : `! the scheduled backup failed: ${done.why}`);
  }
  if (o.signal?.aborted || !drillDue(readBackupState(file), o.settings, o.now)) return;
  const drill = (await runDrill(o)).drill;
  if (drill && !o.signal?.aborted) o.log(drill.ok ? `the restore drill passed (${drill.name})` : `! the restore drill failed: ${drill.why}`);
}
