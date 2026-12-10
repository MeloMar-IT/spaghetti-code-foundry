import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadRunAsync, rewriteRunMark, runDirOf, type RunBrief } from "./state.js";

/** Runs that ended are kept with their workspace this many days by default. */
export const WORKSPACE_KEEP_DAYS = 3;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const ENDED = new Set<string>(["succeeded", "failed", "cancelled", "stopped"]);

/** What the run page and the API say about a run whose workspace was removed. */
export const WORKSPACE_REMOVED_NOTE = "The workspace of this run was removed to free disk space. The record, logs and evidence are kept. A resume clones the repository again.";

export interface WorkspaceCleanupOptions {
  runsDir: string;
  /** Keep the workspace of an ended run this many days; 0 or less turns the clean-up off. */
  days: () => number;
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

/** Unregisters a worktree from its repository (the branch stays). Never throws. */
function unregisterWorktree(repo: string, dir: string): void {
  try {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", dir], { stdio: "ignore" });
  } catch {
    // not registered any more: the folder is removed below
  }
}

function pruneWorktrees(repo: string): void {
  try {
    execFileSync("git", ["-C", repo, "worktree", "prune"], { stdio: "ignore" });
  } catch {
    // the repository is gone, or not a git repository
  }
}

/**
 * Removes the `workspace/` folder of runs that ended more than `days` days ago. The record, logs and evidence stay, and
 * run.json says when the workspace was removed. Never touched: a run that is running, queued, waiting or holds a code
 * area; a run whose workspace is not its own `workspace/` folder (a run in place works in the folder of a project, or of
 * a local project). Never throws; a run that cannot be handled is skipped.
 */
export async function cleanWorkspaces(o: WorkspaceCleanupOptions): Promise<WorkspaceCleanupResult> {
  const result: WorkspaceCleanupResult = { removed: [], kept: [] };
  const days = o.days();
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
      if (worktree) unregisterWorktree(worktree, ws);
      await remove(ws);
      if (worktree) pruneWorktrees(worktree);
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
  if (result.removed.length) o.log?.(`removed the workspace of ${result.removed.length} run${result.removed.length === 1 ? "" : "s"} that ended more than ${days} day${days === 1 ? "" : "s"} ago`);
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
