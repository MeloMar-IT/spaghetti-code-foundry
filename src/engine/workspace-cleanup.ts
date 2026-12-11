import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadRunAsync, rewriteRunMark, runDirOf, type RunBrief } from "./state.js";

/** Runs that ended are kept with their workspace this many days by default. */
export const WORKSPACE_KEEP_DAYS = 3;
/** While the disk of the data folder is nearly full, an ended run keeps its workspace at most this many days. */
export const LOW_DISK_KEEP_DAYS = 1;
const GIT_TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const ENDED = new Set<string>(["succeeded", "failed", "cancelled", "stopped"]);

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
  /**
   * The briefs that match, newest first, from the run index. No run.json is read for this: the clean-up reads one
   * run.json at a time, and only for a run whose `workspace/` folder exists.
   */
  candidates: (match: (b: RunBrief) => boolean) => RunBrief[];
  /** True while the run is running, queued or resumed by this server. */
  isBusy: (runId: string) => boolean;
  /** Ids and folders of the runs that hold a code area (see tools/area-lock and running.ts). */
  holders: () => ReadonlySet<string>;
  now?: () => number;
  log?: (line: string) => void;
  /** Gives the event loop a turn between two runs (default: setImmediate). */
  yieldTurn?: () => Promise<void>;
  /** Removes a folder (default: fs/promises, so the server keeps answering). */
  remove?: (dir: string) => Promise<void>;
}

export interface WorkspaceCleanupResult {
  removed: string[];
  /** Runs that were old enough and had a workspace but were kept, with the reason. */
  kept: { runId: string; why: string }[];
}

const defaultYield = (): Promise<void> => new Promise((r) => setImmediate(r));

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

function readDiskLow(o: WorkspaceCleanupOptions): boolean {
  try {
    return o.diskLow?.() ?? false;
  } catch {
    return false;
  }
}

/** One `git worktree` command in the repository of a run, with a time limit. Never throws. */
function worktreeGit(o: WorkspaceCleanupOptions, runName: string, repo: string, args: string[]): void {
  try {
    execFileSync("git", ["-C", repo, "worktree", ...args], { stdio: "ignore", timeout: o.gitTimeoutMs ?? GIT_TIMEOUT_MS, killSignal: "SIGKILL" });
  } catch (e) {
    // Other failures need no word: the worktree is not registered any more, or the repository is gone.
    if ((e as NodeJS.ErrnoException).code === "ETIMEDOUT") o.log?.(`✘ git worktree ${args[0]} for run ${runName} took too long and was stopped`);
  }
}

/**
 * Removes the `workspace/` folder of runs that ended more than `days` days ago (at most `LOW_DISK_KEEP_DAYS` while the
 * disk is nearly full). The record, logs and evidence stay, and run.json says when the workspace was removed. Never touched: a run that is running, queued, waiting or holds a code
 * area; a run whose workspace is not its own `workspace/` folder (a run in place works in the folder of a project, or of
 * a local project). Never throws; a run that cannot be handled is skipped.
 */
export async function cleanWorkspaces(o: WorkspaceCleanupOptions): Promise<WorkspaceCleanupResult> {
  const result: WorkspaceCleanupResult = { removed: [], kept: [] };
  const low = readDiskLow(o);
  const configured = o.days();
  const days = keepDays(configured, low);
  if (!(days > 0)) return result;
  const now = (o.now ?? Date.now)();
  const cutoff = now - days * DAY_MS;
  const endedBefore = (b: RunBrief): boolean => {
    const at = Date.parse(b.finishedAt ?? b.updatedAt);
    return Number.isFinite(at) && at <= cutoff;
  };
  let list: RunBrief[];
  try {
    list = o.candidates((b) => ENDED.has(b.status) && endedBefore(b));
  } catch (e) {
    o.log?.(`✘ the workspace clean-up could not list the runs: ${(e as Error).message}`);
    return result;
  }
  const yieldTurn = o.yieldTurn ?? defaultYield;
  const remove = o.remove ?? ((dir: string) => rm(dir, { recursive: true, force: true }));
  for (const b of list) {
    try {
      const runDir = runDirOf(o.runsDir, b.dirName);
      const ws = runDir ? ownWorkspace(runDir) : undefined;
      if (!runDir || !ws) continue; // nothing to remove: the usual case for old runs
      const holders = o.holders();
      if (o.isBusy(b.runId) || o.isBusy(b.dirName)) {
        result.kept.push({ runId: b.dirName, why: "running or queued" });
        continue;
      }
      if (holders.has(b.runId) || holders.has(b.dirName) || holders.has(resolve(runDir))) {
        result.kept.push({ runId: b.dirName, why: "holds a code area" });
        continue;
      }
      // One run.json at a time, never all at once.
      const s = await loadRunAsync(o.runsDir, b.dirName);
      if (!s || !ENDED.has(s.status)) {
        result.kept.push({ runId: b.dirName, why: "not ended" });
        continue;
      }
      // The run works in its own folder only: a run in place, or a workdir somewhere else, is somebody's own folder.
      if (!s.workdir || resolve(s.workdir) !== resolve(ws)) {
        result.kept.push({ runId: b.dirName, why: "the workspace is not the run's own folder" });
        continue;
      }
      if (o.isBusy(b.runId) || o.isBusy(b.dirName)) continue; // a resume was queued while we read
      const worktree = s.branch && s.repo ? s.repo : undefined;
      // The branch stays: only the worktree is unregistered. When git fails, the folder is removed anyway.
      if (worktree) worktreeGit(o, b.dirName, worktree, ["remove", "--force", ws]);
      await remove(ws);
      if (worktree) worktreeGit(o, b.dirName, worktree, ["prune"]);
      const at = new Date((o.now ?? Date.now)()).toISOString();
      // The time of run.json is kept, so the run does not move in the list; a failed write only loses the note.
      if (!rewriteRunMark(runDir, (r) => (typeof r.workspaceRemovedAt === "string" ? undefined : { ...r, workspaceRemovedAt: at }))) {
        o.log?.(`the workspace of run ${b.dirName} was removed, but its record could not say so`);
      }
      result.removed.push(b.dirName);
    } catch (e) {
      o.log?.(`✘ the workspace of run ${b.dirName} could not be removed: ${(e as Error).message}`);
    }
    await yieldTurn();
  }
  if (result.removed.length) {
    const why = low && days < configured ? " (the disk is nearly full)" : "";
    o.log?.(`removed the workspace of ${result.removed.length} run${result.removed.length === 1 ? "" : "s"} that ended more than ${days} day${days === 1 ? "" : "s"} ago${why}`);
  }
  return result;
}

export interface WorkspaceCleanerOptions extends WorkspaceCleanupOptions {
  /** At least this long between two clean-ups (default one hour). */
  everyMs?: number;
  /** Resolves when the run index is ready: the first clean-up waits for it (default: no wait). */
  ready?: () => Promise<void>;
}

/** Runs the clean-up once at start, then at most once an hour. */
export class WorkspaceCleaner {
  private timer?: NodeJS.Timeout;
  private last?: number;
  private inFlight?: Promise<WorkspaceCleanupResult | undefined>;
  private stopped = false;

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
        return await cleanWorkspaces(this.o);
      } catch (e) {
        this.o.log?.(`✘ the workspace clean-up failed: ${(e as Error).message}`);
        return undefined;
      } finally {
        this.inFlight = undefined;
      }
    })();
    return this.inFlight;
  }
}
