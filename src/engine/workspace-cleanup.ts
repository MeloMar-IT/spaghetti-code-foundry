import { execFile } from "node:child_process";
import { lstatSync, renameSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cleanEnv } from "./diff.js";
import { cleanArchivedHomes, HOME_REMOVING_DIR, homeExtras, isRealRunFolder, isThere, moveHomeExtras } from "./home-cleanup.js";
import { RunHeldError, RunStateBusyError, takeRunDriver, type RunDriver } from "./run-driver.js";
import { listRunIds, loadRun, loadRunAsync, RUN_ID_RE, rewriteRunMark, runDirOf, runFile, runsArchiveIn, type RunBrief, type RunSummary } from "./state.js";

/** Runs that ended are kept with their workspace this many days by default. */
export const WORKSPACE_KEEP_DAYS = 3;
/** While the disk of the data folder is nearly full, an ended run keeps its workspace at most this many days. */
export const LOW_DISK_KEEP_DAYS = 1;
/** A run waiting for an answer to a reliability question keeps its workspace at least this many days, also while the disk is nearly full. */
export const QUESTION_KEEP_DAYS = 14;
const WAITS_FOR_ANSWER = "waits for an answer to a reliability question";
/** A workspace is renamed to this folder of its run first and then deleted, so `workspace/` is never half deleted. */
export const WORKSPACE_REMOVING_DIR = "workspace.removing";
const GIT_TIMEOUT_MS = 30_000;
/** The longest the delete of one folder may take. What is deleted stays deleted, so the next try goes on from there. */
const REMOVE_TIMEOUT_MS = 300_000;
/** How much longer than its time limit the clean-up waits for a child: the kill of the child comes first. */
const KILL_GRACE_MS = 1_000;
const TOOK_TOO_LONG = "it took too long and was stopped";
/** What the child process of a delete runs. The folder comes in the environment, never in the code. */
const REMOVE_SCRIPT = 'try { require("node:fs").rmSync(process.env.FACTORY_REMOVE_DIR, { recursive: true, force: true }); } catch (e) { process.stderr.write(String(e.message)); process.exitCode = 1; }';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const ENDED = new Set<string>(["succeeded", "failed", "cancelled", "stopped"]);
/** The sweep of leftovers gives the event loop a turn after this many runs. */
const SWEEP_YIELD_EVERY = 50;

/** What the run page and the API say about a run whose workspace was removed. */
export const WORKSPACE_REMOVED_NOTE = "The workspace of this run was removed to free disk space. The record, logs and evidence are kept. A resume clones the repository again.";

export interface WorkspaceCleanupOptions {
  runsDir: string;
  /** Keep the workspace of an ended run this many days; 0 or less turns the clean-up off. */
  days: () => number;
  /** True while the disk of the data folder is under `monitor.disk_low.percent`. A throw counts as false. */
  diskLow?: () => boolean;
  /** The longest one git command of the clean-up may take (default 30 seconds). */
  gitTimeoutMs?: number;
  /** The git program; tests put a script here. */
  gitBin?: string;
  /**
   * The briefs that match, newest first, from the run index. No run.json is read for this: the clean-up reads one
   * run.json at a time, and only for a run whose `workspace/` folder exists.
   */
  candidates: (match: (b: RunBrief) => boolean) => RunBrief[];
  /** True while the run is running, queued or resumed by this server. */
  isBusy: (runId: string) => boolean;
  /** True while the run is queued or active in this server. Asked under the driver lock, so it must not read that lock. */
  isScheduled: (runId: string) => boolean;
  /**
   * Ids and folders of the runs that hold a code area (see tools/area-lock and running.ts). With `complete: false` the lock read
   * left something out (a lock file or folder that could not be read, or a cut list): no workspace is removed then, because
   * a lock that could not be read may name any run.
   */
  holders: () => ReadonlySet<string> | { ids: ReadonlySet<string>; complete: boolean };
  now?: () => number;
  log?: (line: string) => void;
  /** Gives the event loop a turn between two runs (default: setImmediate). */
  yieldTurn?: () => Promise<void>;
  /** Removes a folder (default: in a child process, which is stopped after `removeTimeoutMs`). */
  remove?: (dir: string) => Promise<void>;
  /** The node program of the default delete; tests put a script here. */
  removeBin?: string;
  /** The longest the delete of one folder may take (default 5 minutes). */
  removeTimeoutMs?: number;
}

export interface WorkspaceCleanupResult {
  removed: string[];
  /** Runs that were old enough and had a workspace but were kept, with the reason. */
  kept: { runId: string; why: string }[];
  /** Runs with a `workspace.removing` folder that could not be deleted. */
  leftovers: string[];
  /** Runs in `runs/` whose home caches were removed (also those whose workspace was gone or not their own). */
  homes: string[];
  /** Archived runs (`runs-archive/`) whose home caches were removed. */
  archivedHomes: string[];
}

const HOME_WHAT = "the caches in home/";
const defaultYield = (): Promise<void> => new Promise((r) => setImmediate(r));
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `work`, or `late` when it has not settled after `ms`. `work` must not reject. */
function withDeadline<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((done) => {
    timer = setTimeout(done, ms, late);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Removes a folder in a process of its own. A delete that stalls can then be killed, and it holds no thread of this
 * server's file system pool.
 */
function removeInChild(dir: string, ms: number, bin: string): Promise<void> {
  return new Promise((done, fail) => {
    execFile(bin, ["-e", REMOVE_SCRIPT], { env: cleanEnv({ FACTORY_REMOVE_DIR: dir }), timeout: ms, killSignal: "SIGKILL", windowsHide: true }, (err, _stdout, stderr) => {
      if (!err) done();
      else if (err.killed || err.signal === "SIGKILL") fail(new Error(TOOK_TOO_LONG));
      else fail(new Error(stderr.trim() || err.message));
    });
  });
}

/** The `workspace/` folder of a run, when it is a real folder (a link is never followed). */
function ownWorkspace(runDir: string): string | undefined {
  const dir = join(runDir, "workspace");
  try {
    return lstatSync(dir).isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** The days an ended run keeps its workspace: shorter while the disk is nearly full. 0 or less stays off. */
export function keepDays(configured: number, diskLow: boolean): number {
  return configured > 0 && diskLow ? Math.min(configured, LOW_DISK_KEEP_DAYS) : configured;
}

/** The days a run that waits for an answer to a reliability question keeps its workspace: at least `QUESTION_KEEP_DAYS`. */
export function questionKeepDays(configured: number): number {
  return Math.max(configured, QUESTION_KEEP_DAYS);
}

/**
 * True for a run stopped at `reliability_question` (a sub-flow prefix is allowed) that the owner has not answered: an
 * answer resumes the run and changes its status. Mirrors `stoppedStep` and `QUESTION_STEPS` in src/next-step.ts, which
 * the engine does not import.
 */
export function waitsForReliabilityAnswer(s: Pick<RunSummary, "status" | "reason">): boolean {
  return s.status === "stopped" && /stopped at step "(?:[\w-]+\/)*reliability_question"/.test(s.reason ?? "");
}

function readDiskLow(o: WorkspaceCleanupOptions): boolean {
  try {
    return o.diskLow?.() ?? false;
  } catch {
    return false;
  }
}

/** `git worktree prune` in the repository of a run, with a time limit; the server goes on meanwhile. Never rejects. */
async function pruneWorktrees(o: WorkspaceCleanupOptions, runName: string, repo: string): Promise<void> {
  const ms = o.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const stopped = new Promise<boolean>((done) => {
    execFile(o.gitBin ?? "git", ["-C", repo, "worktree", "prune"], { timeout: ms, killSignal: "SIGKILL", windowsHide: true }, (err) => {
      // Other failures need no word: the repository is gone.
      done(!!err && (err.killed === true || err.signal === "SIGKILL"));
    });
  }).catch(() => false); // git could not be started at all
  if (await withDeadline(stopped, ms + KILL_GRACE_MS, true)) o.log?.(`✘ git worktree prune for run ${runName} took too long and was stopped`);
}

const notDeleted = (runName: string, why: string, what = "the old workspace"): string => `✘ ${what} of run ${runName} could not be deleted: ${why}; the next clean-up tries again`;

/** Deletes a moved workspace or home folder, with a time limit. False when it is still there: the failure is logged. Never throws. */
async function deleteMoved(o: WorkspaceCleanupOptions, runName: string, dir: string, what = "the old workspace"): Promise<boolean> {
  const ms = o.removeTimeoutMs ?? REMOVE_TIMEOUT_MS;
  const remove = async (): Promise<string | undefined> => {
    try {
      await (o.remove ? o.remove(dir) : removeInChild(dir, ms, o.removeBin ?? process.execPath));
      return isThere(dir) ? "it is still there" : undefined;
    } catch (e) {
      return reason(e);
    }
  };
  const why = await withDeadline<string | undefined>(remove(), ms + KILL_GRACE_MS, TOOK_TOO_LONG);
  if (why === undefined) return true;
  o.log?.(notDeleted(runName, why, what));
  return false;
}

/** Deletes the `workspace.removing` and `home.removing` of a run, when there. `present` is false when there was neither. */
async function clearLeftovers(o: WorkspaceCleanupOptions, runName: string, runDir: string): Promise<{ present: boolean; ok: boolean }> {
  let present = false;
  let ok = true;
  for (const [name, what] of [[WORKSPACE_REMOVING_DIR, undefined], [HOME_REMOVING_DIR, HOME_WHAT]] as const) {
    const dir = join(runDir, name);
    if (!isThere(dir)) continue;
    present = true;
    if (!(await deleteMoved(o, runName, dir, what))) ok = false;
  }
  return { present, ok };
}

/** When a run ended: `finishedAt`, else the time run.json was last written (the `updatedAt` of the run index). */
function endedAt(runDir: string, s: RunSummary): number {
  return s.finishedAt ? Date.parse(s.finishedAt) : statSync(runFile(runDir)).mtimeMs;
}

type Moved = { trash?: string; homeTrash?: string; why?: string };

/**
 * Takes the run's driver lock (the one a resume takes), checks the run again and renames its workspace aside, without
 * waiting in between: a resume sees the workspace either whole or gone, and a held lock keeps the workspace. The lock
 * stays held while git prunes the worktree (the server goes on meanwhile) and until the record is updated.
 */
async function moveAside(o: WorkspaceCleanupOptions, runDir: string, b: RunBrief, cutoff: number, questionCutoff: number, want: { workspace: boolean; home: boolean }): Promise<Moved> {
  let driver: RunDriver;
  try {
    driver = takeRunDriver(runDir, 0);
  } catch (e) {
    if (e instanceof RunHeldError) return { why: "driven by another process" };
    if (e instanceof RunStateBusyError) return { why: "its record is being written" };
    throw e;
  }
  try {
    if (o.isScheduled(b.runId) || o.isScheduled(b.dirName)) return { why: "running or queued" };
    const s = loadRun(o.runsDir, b.dirName);
    if (!s || !ENDED.has(s.status)) return { why: "not ended" };
    // a time that cannot be read is NaN, which is never old enough
    const ended = endedAt(runDir, s);
    if (!(ended <= cutoff)) return { why: "ended again since it was listed" };
    if (waitsForReliabilityAnswer(s) && !(ended <= questionCutoff)) return { why: WAITS_FOR_ANSWER };
    const out: Moved = {};
    if (want.workspace) {
      const ws = ownWorkspace(runDir);
      // The run works in its own folder only: a run in place, or a workdir somewhere else, is somebody's own folder.
      if (!ws || !s.workdir || resolve(s.workdir) !== resolve(ws)) {
        out.why = "the workspace is not the run's own folder";
      } else {
        const trash = join(runDir, WORKSPACE_REMOVING_DIR);
        renameSync(ws, trash);
        out.trash = trash;
        // The branch stays: the worktree's folder is gone now, so prune only unregisters it.
        if (s.branch && s.repo) await pruneWorktrees(o, b.dirName, s.repo);
        const at = new Date((o.now ?? Date.now)()).toISOString();
        // The time of run.json is kept, so the run does not move in the list; a failed write only loses the note.
        if (!rewriteRunMark(runDir, (r) => (typeof r.workspaceRemovedAt === "string" ? undefined : { ...r, workspaceRemovedAt: at }))) {
          o.log?.(`the workspace of run ${b.dirName} was removed, but its record could not say so`);
        }
      }
    }
    if (want.home) {
      const h = moveHomeExtras(runDir);
      if (h.why) o.log?.(`✘ some files in home/ of run ${b.dirName} could not be moved aside: ${h.why}; the next clean-up tries again`);
      if (h.trash) out.homeTrash = h.trash;
    }
    return out;
  } finally {
    driver.release(0);
  }
}

/** The ids in `runs-archive/`, found on their own so that a leftover there is deleted after a restart. */
function archivedNames(o: WorkspaceCleanupOptions): string[] {
  const archive = runsArchiveIn(o.runsDir);
  return archive ? listRunIds(archive).filter((id) => RUN_ID_RE.test(id)) : [];
}

export interface LeftoverResult {
  /** False when the runs could not be listed. */
  listed: boolean;
  removed: string[];
  failed: string[];
}

/**
 * Deletes the `workspace.removing` folders that an earlier removal left (a stopped server, a failed delete), of every run
 * or of the given run folders. Nothing uses them, so no lock is needed. Never throws.
 */
export async function removeLeftoverWorkspaces(o: WorkspaceCleanupOptions, only?: readonly string[]): Promise<LeftoverResult> {
  const result: LeftoverResult = { listed: false, removed: [], failed: [] };
  let names: readonly string[];
  try {
    names = only ?? [...new Set([...o.candidates(() => true).map((b) => b.dirName), ...archivedNames(o)])];
  } catch (e) {
    o.log?.(`✘ the workspace clean-up could not list the runs: ${(e as Error).message}`);
    return result;
  }
  result.listed = true;
  const yieldTurn = o.yieldTurn ?? defaultYield;
  let seen = 0;
  for (const name of names) {
    let worked = false;
    try {
      const runDir = runDirOf(o.runsDir, name);
      if (runDir && isRealRunFolder(runDir, dirname(o.runsDir))) {
        const r = await clearLeftovers(o, name, runDir);
        if (r.present) {
          worked = true;
          (r.ok ? result.removed : result.failed).push(name);
        }
      }
    } catch (e) {
      o.log?.(notDeleted(name, (e as Error).message));
      result.failed.push(name);
    }
    seen++;
    if (worked || seen % SWEEP_YIELD_EVERY === 0) await yieldTurn();
  }
  return result;
}

/** The holder set of the options, with whether the lock read behind it was complete. A plain set counts as complete. */
function holdersOf(o: Pick<WorkspaceCleanupOptions, "holders">): { ids: ReadonlySet<string>; complete: boolean } {
  const h = o.holders();
  return "ids" in h ? h : { ids: h, complete: true };
}

/**
 * Removes the `workspace/` folder of runs that ended more than `days` days ago (at most `LOW_DISK_KEEP_DAYS` while the
 * disk is nearly full). The same runs, and the archived ones past the same time, also lose what tools left in `home/`
 * (caches, downloads), except the agents' folders and credential files (`KEPT_IN_HOME`), even when the workspace is
 * gone or not the run's own. The record, logs and evidence stay, and run.json says when the workspace was removed. Runs past
 * the configured days go first; then, while the disk stays low, the younger ones, oldest first. Never touched: a run
 * that waits for an answer to a reliability question is kept `QUESTION_KEEP_DAYS` days (or `days` if longer), also while
 * the disk is nearly full. Never touched: a run that is running, queued, waiting, driven by a process or holds a code area; a run whose workspace is not its own
 * `workspace/` folder (a run in place works in the folder of a project, or of a local project). Never throws; a run that
 * cannot be handled is skipped.
 */
export async function cleanWorkspaces(o: WorkspaceCleanupOptions): Promise<WorkspaceCleanupResult> {
  const result: WorkspaceCleanupResult = { removed: [], kept: [], leftovers: [], homes: [], archivedHomes: [] };
  const configured = o.days();
  if (!(configured > 0)) return result;
  const days = keepDays(configured, readDiskLow(o));
  const now = (o.now ?? Date.now)();
  const cutoff = now - days * DAY_MS;
  const dueCutoff = now - configured * DAY_MS;
  // A run that waits for an answer to a reliability question: disk state is ignored, so the low-disk rule never applies.
  const questionCutoff = now - questionKeepDays(configured) * DAY_MS;
  const briefEnd = (b: RunBrief): number => Date.parse(b.finishedAt ?? b.updatedAt);
  let list: RunBrief[];
  try {
    list = o.candidates((b) => ENDED.has(b.status) && briefEnd(b) <= cutoff);
  } catch (e) {
    o.log?.(`✘ the workspace clean-up could not list the runs: ${(e as Error).message}`);
    return result;
  }
  const due = list.filter((b) => briefEnd(b) <= dueCutoff);
  const early = list.filter((b) => briefEnd(b) > dueCutoff).sort((a, b) => briefEnd(a) - briefEnd(b));
  const yieldTurn = o.yieldTurn ?? defaultYield;
  let removedEarly = false;
  for (const [i, b] of [...due, ...early].entries()) {
    const isEarly = i >= due.length;
    const keep = (why: string): void => void result.kept.push({ runId: b.dirName, why });
    try {
      const runDir = runDirOf(o.runsDir, b.dirName);
      if (!runDir) continue;
      // A linked run folder is never touched, not even its leftovers: checked before anything is deleted or moved.
      if (!isRealRunFolder(runDir, dirname(o.runsDir))) {
        o.log?.(`✘ run ${b.dirName} is not a real folder inside the data folder; it is not touched`);
        continue;
      }
      // before the look for a workspace: after a failed delete there is none
      const cleared = (await clearLeftovers(o, b.dirName, runDir)).ok;
      if (!cleared) result.leftovers.push(b.dirName);
      const ws = ownWorkspace(runDir);
      const extras = homeExtras(runDir);
      // An unreadable home/ only leaves home/ out: the workspace is still judged on its own.
      if (extras.error) o.log?.(`✘ could not read home/ of run ${b.dirName}: ${extras.error}; only its workspace is cleaned`);
      const homeNames = extras.error ? [] : extras.names;
      if (!ws && !homeNames.length) continue; // nothing to remove: the usual case for old runs
      if (isEarly && !readDiskLow(o)) {
        o.log?.(`the disk has room again: the other workspaces are kept until they are ${configured} days old`);
        break;
      }
      if (!cleared) {
        keep("an earlier removal is not finished");
        continue;
      }
      const held = holdersOf(o);
      const holders = held.ids;
      if (o.isBusy(b.runId) || o.isBusy(b.dirName)) {
        keep("running or queued");
        continue;
      }
      if (holders.has(b.runId) || holders.has(b.dirName) || holders.has(resolve(runDir))) {
        keep("holds a code area");
        continue;
      }
      if (!held.complete) {
        keep("a lock folder could not be read");
        continue;
      }
      // One run.json at a time, never all at once.
      const s = await loadRunAsync(o.runsDir, b.dirName);
      if (!s || !ENDED.has(s.status)) {
        keep("not ended");
        continue;
      }
      const ownWs = !!ws && !!s.workdir && resolve(s.workdir) === resolve(ws);
      if (ws && !ownWs) keep("the workspace is not the run's own folder");
      if (!ownWs && !homeNames.length) continue;
      if (waitsForReliabilityAnswer(s) && !(endedAt(runDir, s) <= questionCutoff)) {
        keep(WAITS_FOR_ANSWER);
        continue;
      }
      if (o.isBusy(b.runId) || o.isBusy(b.dirName)) continue; // a resume was queued while we read
      const moved = await moveAside(o, runDir, b, isEarly ? cutoff : dueCutoff, questionCutoff, { workspace: ownWs, home: homeNames.length > 0 });
      if (moved.why) keep(moved.why);
      if (moved.trash) result.removed.push(b.dirName);
      if (moved.homeTrash) result.homes.push(b.dirName);
      if (moved.trash || moved.homeTrash) removedEarly ||= isEarly;
      // The slow part, without the lock: a resume meanwhile makes a fresh `workspace/`.
      if (moved.trash && !(await deleteMoved(o, b.dirName, moved.trash))) result.leftovers.push(b.dirName);
      if (moved.homeTrash && !(await deleteMoved(o, b.dirName, moved.homeTrash, HOME_WHAT))) result.leftovers.push(b.dirName);
    } catch (e) {
      o.log?.(`✘ the workspace of run ${b.dirName} could not be removed: ${(e as Error).message}`);
    }
    await yieldTurn();
  }
  if (result.removed.length) {
    const limit = removedEarly ? days : configured;
    const why = removedEarly ? " (the disk is nearly full)" : "";
    o.log?.(`removed the workspace of ${result.removed.length} run${result.removed.length === 1 ? "" : "s"} that ended more than ${limit} day${limit === 1 ? "" : "s"} ago${why}`);
  }
  if (result.homes.length) {
    const limit = removedEarly ? days : configured;
    const why = removedEarly ? " (the disk is nearly full)" : "";
    o.log?.(`removed what tools left in home/ of ${result.homes.length} run${result.homes.length === 1 ? "" : "s"} that ended more than ${limit} day${limit === 1 ? "" : "s"} ago${why}`);
  }
  const a = await cleanArchivedHomes({
    runsDir: o.runsDir,
    due: (name, runDir) => {
      try {
        const held = holdersOf(o);
        const holders = held.ids;
        if (o.isBusy(name) || holders.has(name) || holders.has(resolve(runDir)) || !held.complete) return false;
        const s = loadRun(o.runsDir, name);
        if (!s || !ENDED.has(s.status)) return false;
        // The disk is read again for each run: a disk that got room in this pass keeps the younger homes.
        const cut = now - keepDays(configured, readDiskLow(o)) * DAY_MS;
        const ended = endedAt(runDir, s);
        return ended <= cut && !(waitsForReliabilityAnswer(s) && !(ended <= questionCutoff));
      } catch {
        return false;
      }
    },
    deleteDir: (n, d) => deleteMoved(o, n, d, HOME_WHAT),
    yieldTurn,
    log: o.log,
  });
  result.archivedHomes.push(...a.cleaned);
  result.leftovers.push(...a.leftovers);
  if (a.cleaned.length) o.log?.(`removed what tools left in home/ of ${a.cleaned.length} archived run${a.cleaned.length === 1 ? "" : "s"}`);
  return result;
}

export interface WorkspaceCleanerOptions extends WorkspaceCleanupOptions {
  /** At least this long between two clean-ups (default one hour). */
  everyMs?: number;
  /** Resolves when the run index is ready: the first clean-up waits for it (default: no wait). */
  ready?: () => Promise<void>;
}

/**
 * Runs the clean-up once at start, then at most once an hour. The first one also deletes what an earlier removal left, of
 * every run, also with the clean-up turned off; what cannot be deleted is tried again later.
 */
export class WorkspaceCleaner {
  private timer?: NodeJS.Timeout;
  private last?: number;
  private inFlight?: Promise<WorkspaceCleanupResult | undefined>;
  private stopped = false;
  /** True once every run was checked for leftovers. */
  private swept = false;
  /** Run folders whose leftover could not be deleted. */
  private pending = new Set<string>();

  constructor(private readonly o: WorkspaceCleanerOptions) {}

  /** Cleans at once (after the index is ready), then looks again every hour. */
  start(): void {
    if (this.timer || this.stopped) return;
    void this.tick();
    const every = this.o.everyMs ?? HOUR_MS;
    this.timer = setInterval(() => void this.tick(), Math.min(every, HOUR_MS));
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One clean-up unless one ran less than `everyMs` ago or is running. Undefined when it was skipped. Never throws. */
  tick(): Promise<WorkspaceCleanupResult | undefined> {
    if (this.stopped) return Promise.resolve(undefined);
    if (this.inFlight) return this.inFlight;
    const now = (this.o.now ?? Date.now)();
    if (this.last !== undefined && now - this.last < (this.o.everyMs ?? HOUR_MS)) return Promise.resolve(undefined);
    this.last = now;
    this.inFlight = (async () => {
      try {
        await this.o.ready?.();
        if (this.stopped) return undefined;
        await this.sweep();
        const result = await cleanWorkspaces(this.o);
        for (const id of result.leftovers) this.pending.add(id);
        return result;
      } catch (e) {
        this.o.log?.(`✘ the workspace clean-up failed: ${(e as Error).message}`);
        return undefined;
      } finally {
        this.inFlight = undefined;
      }
    })();
    return this.inFlight;
  }

  /** Checks every run until one listing worked, then only the leftovers that could not be deleted. */
  private async sweep(): Promise<void> {
    if (this.swept && !this.pending.size) return;
    const r = await removeLeftoverWorkspaces(this.o, this.swept ? [...this.pending] : undefined);
    if (!r.listed) return;
    this.swept = true;
    this.pending = new Set(r.failed);
  }
}
