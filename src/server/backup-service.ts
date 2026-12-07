import { backupTick } from "../data/backup-schedule.js";
import { isImportPaused } from "../data/import-pause.js";
import { isRetired } from "../data/install.js";
import { factoryHome } from "../flow/load.js";
import type { ApiContext } from "./server.js";

/** How often the server looks whether a backup or a restore drill is due (#1045). */
export const BACKUP_CHECK_MS = 10 * 60_000;

/**
 * Runs the scheduled backups and restore drills, one at a time. A retired install and an import that waits for the
 * owner make none. Returns the stop: it ends the timer and cancels a backup that runs.
 */
export function startBackups(ctx: ApiContext, log: (line: string) => void, everyMs = BACKUP_CHECK_MS): () => void {
  const stop = new AbortController();
  let busy = false;
  const tick = async (): Promise<void> => {
    const home = process.env.FACTORY_HOME ?? factoryHome();
    if (busy || isRetired(home) || isImportPaused(home)) return;
    busy = true;
    try {
      await backupTick({ home, settings: ctx.config().backup, now: Date.now(), runsDir: ctx.opts.runsDir, signal: stop.signal, log });
    } catch (e) {
      log(`! the scheduled backup failed (${(e as NodeJS.ErrnoException).code ?? (e as Error).name})`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    stop.abort();
  };
}
