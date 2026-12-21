/**
 * The journal of the folder swap of an import (#1674). `switchTo` (import.ts) renames the data folder away and the new
 * folder into its place; a stop between the two (kill, power cut) would leave the data folder missing. The swap is
 * written to `<data folder>.import-switch.json` first (the data folder itself moves, so the journal lives next to it).
 * The next start, or the next import, puts the data folder back as it was. When it is not clear what happened, nothing
 * is touched and the caller refuses with the folder names; the journal and the staging folder stay as evidence.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { syncFolder } from "../config.js";
import { acquireLock, explicitHome, lockPath, releaseLock, removeTree } from "../home-migrate.js";
import { homePaths } from "../home.js";

export const switchJournalPath = (home: string): string => `${home}.import-switch.json`;

export interface SwitchJournal {
  version: 1;
  /** `<home>.importing-<pid>`: the new folder. */
  staging: string;
  /** Device and inode of the staging folder: tells a finished swap from a home made by someone else. */
  stagingDev: number;
  stagingIno: number;
  was: "missing" | "empty" | "data";
  /** `<home>.before-import-<stamp>`: where the old data goes. Set exactly when `was` is "data". */
  keptAs?: string;
  /** Set by recovery once the data folder is back, before it removes the staging folder. */
  undone?: true;
  pid: number;
  at: string;
}

export type SettleOutcome = "none" | "finished" | "undone" | "stuck" | "busy";

interface WriteOptions {
  sync?: (dir: string) => void;
}

/** Writes the journal through a temporary file and flushes it and its folder. A failure leaves no temporary file. */
export function writeSwitchJournal(home: string, j: SwitchJournal, o?: WriteOptions): void {
  const sync = o?.sync ?? syncFolder;
  const path = switchJournalPath(home);
  const tmp = `${path}.tmp`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(j));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  sync(dirname(home));
}

export function clearSwitchJournal(home: string, o?: WriteOptions): void {
  rmSync(switchJournalPath(home), { force: true });
  (o?.sync ?? syncFolder)(dirname(home));
}

const STAMP = /^\d{8}T\d{6}Z$/;
const PID = /^\d{1,10}$/;

function tail(path: unknown, prefix: string): string | undefined {
  return typeof path === "string" && path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}

/** The journal of this data folder; undefined when there is none, "broken" when it is not one this folder can use. */
export function readSwitchJournal(home: string): SwitchJournal | "broken" | undefined {
  let text: string;
  try {
    text = readFileSync(switchJournalPath(home), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "broken";
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return "broken";
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "broken";
  const j = raw as Record<string, unknown>;
  if (j.version !== 1) return "broken";
  const staging = tail(j.staging, `${home}.importing-`);
  if (staging === undefined || !PID.test(staging)) return "broken";
  if (j.was !== "missing" && j.was !== "empty" && j.was !== "data") return "broken";
  if (typeof j.stagingDev !== "number" || typeof j.stagingIno !== "number") return "broken";
  if (typeof j.pid !== "number" || typeof j.at !== "string") return "broken";
  if (j.undone !== undefined && j.undone !== true) return "broken";
  let keptAs: string | undefined;
  if (j.keptAs !== undefined) {
    const stamp = tail(j.keptAs, `${home}.before-import-`);
    if (stamp === undefined || !STAMP.test(stamp)) return "broken";
    keptAs = j.keptAs as string;
  }
  if ((j.was === "data") !== (keptAs !== undefined)) return "broken";
  return {
    version: 1, staging: j.staging as string, stagingDev: j.stagingDev, stagingIno: j.stagingIno, was: j.was,
    ...(keptAs ? { keptAs } : {}), ...(j.undone ? { undone: true as const } : {}), pid: j.pid, at: j.at,
  };
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

function isStagingFolder(home: string, j: SwitchJournal): boolean {
  try {
    const st = lstatSync(home);
    return st.isDirectory() && st.dev === j.stagingDev && st.ino === j.stagingIno;
  } catch {
    return false;
  }
}

const stuckMessage = (home: string, j: SwitchJournal | "broken"): string => {
  const journal = switchJournalPath(home);
  if (j === "broken") return `an import into ${home} stopped halfway and its journal ${journal} cannot be used: look at the folders next to ${home}, put the folder you want in place as ${home}, then delete ${journal}.`;
  return `an import into ${home} stopped halfway and cannot be put right by itself: the data from before is in ${j.keptAs ?? "a folder that is gone"}, the import in ${j.staging}. Put the folder you want in place as ${home}, then delete ${journal}.`;
};

/** What a person is told to do when a journal exists and nothing may be changed. */
const pendingMessage = (home: string): string => `an earlier import into ${home} stopped halfway (${switchJournalPath(home)}): start scf once, or import without --dry-run, to put it right`;

/** Puts an interrupted swap right. Touches nothing when it is not clear what happened ("stuck"). */
export function settleImportSwitch(home: string, o?: { lockWaitMs?: number }): { outcome: SettleOutcome; message?: string } {
  if (readSwitchJournal(home) === undefined) return { outcome: "none" };
  const lock = lockPath(home);
  if (!acquireLock(lock, o?.lockWaitMs ?? 5000)) return { outcome: "busy", message: `another scf process is at work on ${home}: try again` };
  try {
    return settleLocked(home);
  } finally {
    releaseLock(lock);
  }
}

function settleLocked(home: string): { outcome: SettleOutcome; message?: string } {
  const j = readSwitchJournal(home);
  if (j === undefined) return { outcome: "none" };
  if (j === "broken") return { outcome: "stuck", message: stuckMessage(home, j) };
  const stuck = { outcome: "stuck" as const, message: stuckMessage(home, j) };
  const undone = { outcome: "undone" as const, message: `an import into ${home} was stopped while it switched folders; the data folder is as it was before. Run the import again.` };
  const h = exists(home);
  const s = exists(j.staging);
  const k = j.keptAs !== undefined && exists(j.keptAs);
  // The old data is back when this runs. The journal says so before the staging folder goes, so a stop between the
  // removal and the journal's removal leaves a state the next run accepts (not a home it reads as made by someone else).
  const fin = (): { outcome: SettleOutcome; message?: string } => {
    if (!j.undone) writeSwitchJournal(home, { ...j, undone: true });
    if (s) removeTree(j.staging);
    syncFolder(dirname(home));
    clearSwitchJournal(home);
    return undone;
  };

  // an earlier recovery already put the data folder back and stopped before it was done
  if (j.undone && !k && (h || j.was === "missing")) return fin();
  if (h) {
    if (s) return k ? stuck : fin(); // H, S: nothing was renamed (with the old data aside, a new folder was made after the stop)
    if (!isStagingFolder(home, j)) return stuck; // a home made by someone else
    clearSwitchJournal(home);
    return { outcome: "finished", message: `an import into ${home} was stopped at its very end; the imported data is in place. Confirm the import when you start the server.` };
  }
  if (k) renameSync(j.keptAs as string, home);
  else if (j.was === "data") return stuck;
  else if (j.was === "empty") mkdirSync(home, { mode: 0o700 });
  syncFolder(dirname(home));
  return fin();
}

/** Read only: a message when one of the data folders has a journal. */
export function importSwitchPending(homes: readonly string[]): string | undefined {
  for (const h of homes) if (readSwitchJournal(h) !== undefined) return pendingMessage(h);
  return undefined;
}

/** The data folders a start may choose from. */
export function importHomes(env?: NodeJS.ProcessEnv): string[] {
  const explicit = explicitHome(env ?? process.env);
  if (explicit) return [resolve(explicit)];
  const { newHome, oldHome } = homePaths();
  return [newHome, oldHome];
}

/**
 * Called at CLI start, before a data folder is chosen. Returns true when it put an interrupted import right; throws when
 * that is not possible, so no command writes into a missing or wrong data folder.
 */
export function settleInterruptedImports(o?: { homes?: readonly string[]; env?: NodeJS.ProcessEnv; log?: (m: string) => void }): boolean {
  const log = o?.log ?? ((m: string) => void process.stderr.write(`${m}\n`));
  let changed = false;
  for (const home of o?.homes ?? importHomes(o?.env)) {
    const r = settleImportSwitch(home);
    if (r.outcome === "stuck" || r.outcome === "busy") throw new Error(r.message);
    if (r.outcome === "finished" || r.outcome === "undone") {
      log(`note: ${r.message}`);
      changed = true;
    }
  }
  return changed;
}
