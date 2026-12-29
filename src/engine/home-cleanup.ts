import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { RunHeldError, RunStateBusyError, takeRunDriver } from "./run-driver.js";
import { listRunIds, RUN_ID_RE, runsArchiveIn } from "./state.js";

/** What the clean-up takes out of `home/` is renamed to this folder of its run first and then deleted. */
export const HOME_REMOVING_DIR = "home.removing";
/** The names in `home/` that stay: the agents' sessions (and a possibly lent Codex login), configuration and credentials. */
export const KEPT_IN_HOME: ReadonlySet<string> = new Set([".claude", ".claude.json", ".codex", ".config", ".ssh", ".gnupg", ".gitconfig", ".netrc", ".git-credentials"]);
const YIELD_EVERY = 50;

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** True unless the path certainly does not exist. */
export function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** True when the run folder is a real folder (not a link) whose real path lies inside the real `root`. Never throws. */
export function isRealRunFolder(runDir: string, root: string): boolean {
  try {
    if (!lstatSync(runDir).isDirectory()) return false;
    const real = realpathSync(root);
    return realpathSync(runDir).startsWith(real + sep);
  } catch {
    return false;
  }
}

/** The names in `<runDir>/home` that are not kept. A missing `home` gives none; one that cannot be read gives an error. Never throws. */
export function homeExtras(runDir: string): { names: string[]; error?: string } {
  const home = join(runDir, "home");
  try {
    if (!lstatSync(home).isDirectory()) return { names: [], error: "home is not a real folder" };
    return { names: readdirSync(home).filter((n) => !KEPT_IN_HOME.has(n)).sort(byName) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { names: [] };
    return { names: [], error: reason(e) };
  }
}

/**
 * Renames what is not kept in `<runDir>/home` into `<runDir>/home.removing`, one entry at a time and never following a
 * link. On the first failure it stops: what was not moved stays in `home/`. `why` says what went wrong; `trash` is set
 * when the folder was made. `home/` is checked again right before each move: when it is no longer a real folder (a link
 * put in its place) the move stops. `beforeMove` is a test hook. Never throws.
 */
export function moveHomeExtras(runDir: string, beforeMove?: (name: string) => void): { trash?: string; why?: string } {
  const { names, error } = homeExtras(runDir);
  if (error) return { why: error };
  if (!names.length) return {};
  const trash = join(runDir, HOME_REMOVING_DIR);
  if (isThere(trash)) return { why: "an earlier removal is not finished" };
  try {
    mkdirSync(trash, { mode: 0o700 });
  } catch (e) {
    return { why: reason(e) };
  }
  const home = join(runDir, "home");
  for (const name of names) {
    try {
      beforeMove?.(name);
      if (!lstatSync(home).isDirectory()) return { trash, why: "home/ is no longer a real folder" };
      const from = join(home, name);
      lstatSync(from);
      renameSync(from, join(trash, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // gone meanwhile
      return { trash, why: reason(e) };
    }
  }
  return { trash };
}

export interface ArchivedHomesOptions {
  runsDir: string;
  /** True when the run ended long enough ago to lose its caches (and does not wait for an answer). Asked with its id and folder. */
  due: (runName: string, runDir: string) => boolean;
  deleteDir: (runName: string, dir: string) => Promise<boolean>;
  yieldTurn: () => Promise<void>;
  log?: (line: string) => void;
}

/** Removes what tools left in `home/` of the archived runs that are due. Never throws. */
export async function cleanArchivedHomes(o: ArchivedHomesOptions): Promise<{ cleaned: string[]; leftovers: string[] }> {
  const out = { cleaned: [] as string[], leftovers: [] as string[] };
  let ids: string[];
  try {
    const archive = runsArchiveIn(o.runsDir);
    if (!archive) return out;
    ids = listRunIds(archive).filter((id) => RUN_ID_RE.test(id));
    return await walk(o, archive, ids, out);
  } catch (e) {
    o.log?.(`✘ the clean-up of home/ in runs-archive could not list the runs: ${reason(e)}`);
    return out;
  }
}

async function walk(o: ArchivedHomesOptions, archive: string, ids: string[], out: { cleaned: string[]; leftovers: string[] }): Promise<{ cleaned: string[]; leftovers: string[] }> {
  let seen = 0;
  for (const id of ids) {
    const worked = await cleanOne(o, archive, id, out);
    // every entry counts, also the skipped ones: a long list of runs with nothing to do still gives the loop a turn
    seen++;
    if (worked || seen % YIELD_EVERY === 0) await o.yieldTurn();
  }
  return out;
}

/** Cleans the home/ of one archived run. True when it had work to do. Never throws. */
async function cleanOne(o: ArchivedHomesOptions, archive: string, id: string, out: { cleaned: string[]; leftovers: string[] }): Promise<boolean> {
  let worked = false;
  try {
    const runDir = join(archive, id);
    if (!isRealRunFolder(runDir, dirname(o.runsDir))) {
      o.log?.(`✘ run ${id} in runs-archive is not a real folder inside the data folder; its home/ is not touched`);
      return worked;
    }
    const leftover = join(runDir, HOME_REMOVING_DIR);
    if (isThere(leftover)) {
      worked = true;
      if (!(await o.deleteDir(id, leftover))) {
        out.leftovers.push(id);
        return worked;
      }
    }
    const extras = homeExtras(runDir);
    if (extras.error) {
      o.log?.(`✘ could not read home/ of run ${id}: ${extras.error}`);
      return worked;
    }
    if (!extras.names.length || !o.due(id, runDir)) return worked;
    worked = true;
    const moved = lockedMove(runDir);
    if (moved.why) o.log?.(`✘ some files in home/ of run ${id} could not be moved aside: ${moved.why}; the next clean-up tries again`);
    if (moved.trash) {
      out.cleaned.push(id);
      if (!(await o.deleteDir(id, moved.trash))) out.leftovers.push(id);
    }
  } catch (e) {
    o.log?.(`✘ the home/ of run ${id} in runs-archive could not be cleaned: ${reason(e)}`);
  }
  return worked;
}

/** Moves under the run's driver lock; a held lock keeps the folder. Never throws. */
function lockedMove(runDir: string): { trash?: string; why?: string } {
  let driver;
  try {
    driver = takeRunDriver(runDir, 0);
  } catch (e) {
    if (e instanceof RunHeldError) return { why: "driven by another process" };
    if (e instanceof RunStateBusyError) return { why: "its record is being written" };
    return { why: `${basename(runDir)}: ${reason(e)}` };
  }
  try {
    return moveHomeExtras(runDir);
  } finally {
    driver.release(0);
  }
}
