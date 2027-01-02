import { hostRunCap, readHostSize, runLimit, type HostSize } from "../ops/caps.js";
import { UnreadHolders } from "./unread-holders.js";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { flowFileId } from "../promotion/flow-id.js";
import type { Config } from "../config.js";
import type { ApprovalDecision } from "../engine/execute.js";
import { workspaceRefused } from "../engine/isolation.js";
import { knownWorkspace, limitsOf as workspaceLimitsOf, workspaceForJob } from "../workspaces/index.js";
import { DEFAULT_WORKSPACE, validWorkspaceId, type WorkspaceLimits } from "../workspaces/list.js";
import type { RunInputFile } from "../engine/workspace.js";
import { AnswerRefused, answerWaitKey, cancelStoppedRun, cancelWaitingRun, effectiveVars, newRunId, resumeRun, runFlow, saveAnswer, skillWriteRefused } from "../engine/runner.js";
import { markedRunning, markRunInterrupted, recoverRunBeforeRead, RESTART_INTERRUPT, RESTART_INTERRUPTED, RESTART_PAUSE, type RestartPauseIntent } from "../engine/running.js";
import { steppedAsideFor } from "./waiting-issues.js";
import { runDriverHolder, RunHeldError, withRunStateLock, type DriverHolder } from "../engine/run-driver.js";
import { RunIndex } from "../engine/run-index.js";
import { listAllRunIds, listAllRunIdsStrict, listRunBriefs, listRunBriefsAsync, loadRun, loadRunAsync, loadRunStrict, noteRunWritten, projectOfVars, readIndexSlot, slimRunOf, spentToday, type SlimRun, type RunIndexEntry, readLiveLog, runDirOf, runIdTaken, runUpdatedAt, WORKSPACE_REMOVED, RUN_IN_ARCHIVE, isInRunsArchive, setRunArchived, setRunParked, clearRunParked, spentThisMonth, spentThisMonthByWorkspace, spentTodayBy, spentTodayByProject, type ProjectRef, type RunBrief, type RunReferences, type RunSummary, allRunsDirs, indexSlots, isPausedForUpdate } from "../engine/state.js";
import type { Flow } from "../flow/schema.js";
import { redactText } from "../credentials/redact.js";
import { withGhEnv } from "../github.js";
import { defaultOwner, isRefinementRun } from "../auth/run-owner.js";
import { aiAccountIdsOf, type RunAiAccounts } from "../auth/ai-accounts.js";
import { projectDailyBudget as storedProjectBudget } from "../auth/repos.js";
import type { AutonomyLevel } from "../governance/autonomy.js";
import { runAutonomyAtStart } from "../governance/run-autonomy.js";
import { platformHostOf } from "../code-platforms/project.js";

/**
 * A schedule chore of a watcher (the daily release, the daily report): `watcher <id> schedule`. Chores have their own lane:
 * they use no story slot and go before stories, one chore at a time on the whole machine. They run no agent, so they cost
 * nothing; their only load is one test run, which still waits for a test slot.
 */
export const choreWatcherOf = (source?: string): string | undefined => /^watcher (\S+) schedule$/.exec(source ?? "")?.[1];
// The lane rule lives in lanes.ts (pure), so the monitor can use it without importing the scheduler.
import { isChoreRun, ownLane } from "./lanes.js";
export { isChoreRun, ownLane };
import { runIdsStartedToday } from "./usage.js";
import { inOpenSequence, MERGE_GUARD, mergeStarted } from "./overrule.js";
import { stepIs, type QueueLimit } from "../next-step.js";
import { needsClaudeSignIn, roleSpecs, runRoles } from "../agents/targets.js";
import type { Actor } from "../evidence/identity.js";
import { actorOf } from "../evidence/record.js";
import { healerOfQueued, type HealedBy } from "../monitor/healing.js";

const MAX_LOG_LINES = 5000;
/** How often the queue looks again while a helper's cap holds new runs back: a cap ends without any event. */
const CAP_RECHECK_MS = 30_000;

export type Job =
  | { kind: "run"; flow: Flow; task: string; repo: string; vars: Record<string, string>; /** `vars` is final: the folder's settings were applied when it was queued. */ frozenVars?: boolean; /** Files copied into the workspace (server code only). */ files?: RunInputFile[]; /** The watcher's reference repositories (#878); checked again by runFlow. */ references?: RunReferences; /** The connector ids the watcher allows (#1739); checked again by runFlow. */ connectors?: string[];/** Restarts used by the run this one replaces (a watcher, when its workspace was never made). */ envRestarts?: number }
  | { kind: "resume"; runId: string; from?: string; decision?: ApprovalDecision; /** A watcher restarts a run that failed because of its environment: the run counts it. */ envRestart?: true; /** The one retry after the container service came back (#1600): the run records it when it starts. */ dependencyRetry?: true; /** owner: a person caused this resume (#1568); rule: the scheduler queued it itself (#2169). */ healer?: HealedBy; /** The pause of a waiting restart this resume was queued with (#1588). */ pause?: RestartPauseIntent | undefined };

/** Who started a queued resume, for the run's healing record; nothing when the actor says it. */
function healerOption(jobHealer: HealedBy | undefined, source: string | undefined): { healer?: HealedBy } {
  const healer = healerOfQueued(jobHealer, actorOf(source).kind === "watcher");
  return healer ? { healer } : {};
}

export interface QueuedJob {
  runId: string;
  job: Job;
  /** Jobs with the same lock key never run at the same time (e.g. one ticket). */
  lockKey?: string;
  /** Who queued it, e.g. "watcher acme/app#7" or "ui". */
  source?: string;
  /** The id of the account that queued it. */
  owner?: string;
  /** The id of the account that queued it (UI). Absent for watchers, the CLI and older versions. */
  queuedBy?: string;
  /** Set for one_per_repo flows: only one active job per repo key. */
  repoLock?: string;
  enqueuedAt: string;
  /** A bug story: it starts before all other jobs when a slot is free. */
  priority?: boolean;
  /** When the story's issue was created: among priority jobs, the oldest goes first. */
  storyAt?: string;
  /** A priority job that does not count as a bug for `bug_slots_percent`: the fix of a red base branch. */
  outsideShare?: boolean;
  /** The flow's id under `scf promote`, saved when the job was queued (see flowFileId). Absent: the flow's name, or for older jobs the file found when the run starts. */
  flowId?: string;
  /** A resume that is a retry after a time limit (auto_retry.timeouts): it waits for a helper's cap like a new run, it is not a run of the day, and a cancel ends the run. */
  asNewRun?: boolean;
  /** A resume of a paused run that stepped aside for a code area (#1588): it waits until that run no longer works. */
  afterRun?: string;
  /** The workspace (#816), decided when the job was queued. Absent: "default". */
  workspace?: string;
  /** The level the run had when the job was queued (#968), for its start line only; the run works its level out again when it starts. Absent: a resume, an older entry, or a store that could not be read. */
  autonomy?: AutonomyLevel;
}

/** The level a run job has now, or undefined for a resume or when a store has a problem. Never throws. */
function levelAtQueue(job: Job, host?: string): AutonomyLevel | undefined {
  if (job.kind !== "run") return undefined;
  try {
    const r = runAutonomyAtStart({ githubRepo: job.vars.github_repo ?? job.flow.vars?.github_repo, flow: job.flow.name, host });
    return r.problems.length ? undefined : r.autonomy.level;
  } catch {
    return undefined;
  }
}

/** The workspace of a queued job; "default" when it has none (also older entries). */
export const queuedWorkspace = (q: Pick<QueuedJob, "workspace">): string => (validWorkspaceId(q.workspace) ? q.workspace : DEFAULT_WORKSPACE);

export interface JobMeta { workspace?: string; lockKey?: string; source?: string; owner?: string; queuedBy?: string; priority?: boolean; storyAt?: string; outsideShare?: boolean; asNewRun?: boolean; afterRun?: string }

/** How often the queue looks again while a resume waits for another run's code area (#1588). */
const AREA_RECHECK_MS = 30_000;

/**
 * A waiting restart pauses the runs (#1588). While `active()`, each active run stops before its next top-level step;
 * `resume` picks the runs that no watcher resumes: they get a saved resume job.
 */
export interface RestartPause {
  active: () => boolean;
  resume: (job: QueuedJob, run: RunSummary | undefined) => boolean;
}

/** The time a priority job is ordered by: the issue's creation time, else when it was queued. */
const storyTime = (q: QueuedJob): number => {
  const t = Date.parse(q.storyAt ?? q.enqueuedAt);
  return Number.isNaN(t) ? 0 : t;
};

/** A new run of a bug story: what `bug_slots_percent` limits. A resume is never held back (it may hold the turn to merge or a file area). */
const newBug = (q: QueuedJob): boolean => !!q.priority && !q.outsideShare && (q.job.kind === "run" || !!q.asNewRun);

export type RunEvent = { type: "log"; line: string } | { type: "update"; summary: RunSummary };

interface Active {
  queued: QueuedJob;
  controller: AbortController;
  lines: string[];
  summary?: RunSummary;
  listeners: Set<(e: RunEvent) => void>;
  done: Promise<RunSummary | undefined>;
  /** The account the run counts for in limits. Falls back to the run's owner when it is not set (a run nobody owned). */
  account?: string;
  /** The round-robin group: the owner when the job was queued, "" for jobs without an owner. Never changes. */
  group: string;
  /** Evidence only: who cancelled the run. */
  cancelledBy?: Actor;
  /** Set once the run reached a merge: a stop request is not taken any more. */
  merging?: boolean;
  /** The top-level step the run reached last in this process. */
  step?: string;
  /** Queue a resume when the run ends as interrupted by a restart. */
  requeue?: boolean;
  /** Its resume is in the queue already, while the run is still active. */
  savedAhead?: boolean;
  /** The pause of a waiting restart, once its resume is queued (#1588). */
  pause?: RestartPauseIntent;
  /** The pause saved the resume itself (it was not saved ahead before): a failed pause takes it out again. */
  pauseOwnsSave?: boolean;
}

/** Which per-user limit holds a job back. */
export type UserLimit = QueueLimit;
/** Why a pending job is not started, as the queue's watchdog says it. */
export type HoldReason = "lock" | "limit" | "cap" | "account" | "none";

/** How often the queue looks again while a missing AI sign-in holds jobs back: a token set by another process sends no event. */
const SIGN_IN_RECHECK_MS = 30_000;
const DISK_RECHECK_MS = 60_000;
/** How often a new run held for the container service is looked at again (#1598). */
const CONTAINERS_RECHECK_MS = 30_000;

export interface SchedulerOptions {
  runsDir: string;
  /** Test hook: the size of this computer for the host cap of run containers (#1453). Default: read once from node:os. */
  hostSize?: () => HostSize;
  config: () => Config;
  claudeBin?: string;
  /** Test hook: the Codex binary agent steps call. */
  codexBin?: string;
  /** Evals only (src/evals.ts, src/skill-eval/run.ts): every run is a local test (#740), never checked against `promotion.enforce`, and not checked for governance (#665). A job cannot ask for it. */
  localTest?: boolean;
  /** Evals only: folders put first on the PATH of every step of the runs. */
  pathPrefix?: string[];
  /** Where pending jobs are saved so they survive restarts. */
  queueFile?: string;
  /** True while an import waits for the owner (#1042) or the install is retired (#1044): nothing starts. */
  importPaused?: () => boolean;
  /** Test hook: milliseconds between two looks at the queue while a helper's cap holds new runs back. */
  capRecheckMs?: number;
  /** False when the account is blocked or gone: the jobs it queued wait. Without it, no job is held. */
  accountActive?: (accountId: string) => boolean;
  /** The limits of an account. Without it, nobody is limited (CLI, evals). Runs already working are never stopped by a lower limit. */
  userLimits?: (accountId: string) => { maxConcurrent?: number; maxRunsPerDay?: number; dailyBudgetUsd?: number };
  /** The daily cap in USD of a project (#792). Without it, the cap is read from the repository records when `userLimits` is set (the server), else there is none. Test hook / override. */
  projectDailyBudget?: (project: ProjectRef, owner?: string) => number | undefined;
  /** Spend of the runs of a project that started today. Default: read from the run files. Test hook. */
  spentTodayByProject?: (project: ProjectRef) => number;
  /** Spend of an account's runs that started today. Default: read from the run files. */
  spentTodayBy?: (accountId: string) => number;
  /** Where a job whose checks fail is reported (once per job and message). Default: the server log. Test hook. */
  onProblem?: (line: string) => void;
  /** The run index of the server (built at start). Without it the scheduler looks at the files. */
  runIndex?: RunIndex;
  /** The limits of a workspace (#819). Default: the workspace list. Never asked for "default" or in evals. Test hook. */
  workspaceLimits?: (workspaceId: string) => Readonly<WorkspaceLimits>;
  /** Spend of the runs of a workspace that started this UTC month. Default: read from the run files. Test hook. */
  spentThisMonthByWorkspace?: (workspaceId: string) => number;
  /** Spend of all runs that started this UTC month, for `limits.monthly_budget_usd` (#786). Default: read from the run files. Test hook. */
  spentThisMonth?: () => number;
  /** Test hook: the clock for the month rollover timer. */
  now?: () => Date;
  /** Test hook: milliseconds until the scheduler looks again while a workspace's monthly budget holds jobs back (default: the start of the next UTC month, at most 12 hours). */
  monthRecheckMs?: number;
  /** New runs of an account that started today. Default: counted from the run files. */
  startedToday?: (accountId: string) => number;
  /** The AI sign-in of the server: while it is missing, jobs that need Claude wait. `missing` must not block (cached state). Without it (CLI, tests), no job is held. */
  aiSignIn?: { missing: () => boolean; recheck: () => void };
  /**
   * Why no new run may start now: the free space of the data folder's disk is under the limit. Undefined: free enough.
   * Only new runs wait; a resume, a run that works and a stopped run go on. Without it (CLI, tests), nothing is held. Must not block.
   */
  lowDisk?: () => string | undefined;
  /** Test hook: milliseconds between two looks while a low disk holds new runs back. */
  diskRecheckMs?: number;
  /**
   * The run container service and Docker (#1598): while `down()` gives a reason, new runs wait; a resume and a run that
   * works go on. `stale()`: the cached answer is too old, so a new run waits until `recheck()` has asked again. `down`
   * and `stale` must not block. Without it (CLI, evals), nothing is held.
   */
  containerService?: { down: () => string | undefined; dockerDown?: () => boolean; stale?: () => boolean; recheck: () => Promise<unknown> };
  /** Test hook: milliseconds between two looks while the container service holds new runs back. */
  containersRecheckMs?: number;
  /** Test hook: milliseconds between two looks while a resume waits for another run's code area. */
  areaRecheckMs?: number;
  /** Test hook: milliseconds between two looks while a missing sign-in holds jobs back. */
  signInRecheckMs?: number;
  /** Test hook: the AI accounts of a person (default: aiAccountIdsOf). Must not block. */
  aiAccountsOf?: (owner: string | undefined) => RunAiAccounts | undefined;
  onFinished?: (summary: RunSummary, job: QueuedJob) => void;
  /** Called once the finished run has left the active list (after onFinished); errors are ignored. */
  onSettled?: (summary: RunSummary, job: QueuedJob) => void;
  /** Makes a run id (default: newRunId). Tests use it to force a clash. */
  newId?: () => string;
}

const ID_TRIES = 20;

export type ArchiveResult = "done" | "same" | "busy" | "missing" | "removed" | "stored";

export interface AccountInfo {
  id: string;
  blocked: boolean;
}
export interface AccountCancelCounts {
  queued: number;
  running: number;
  waiting: number;
}
export interface AccountCancelled extends AccountCancelCounts {
  accountId: string;
  why: "blocked" | "deleted";
}

export { flowFileId };

/** The account that queued a job. Old entries have no `queuedBy`: a UI run was queued by its owner. */
export function queuerOf(q: QueuedJob): string | undefined {
  return q.queuedBy ?? (q.job.kind === "run" && q.source === "ui" ? q.owner : undefined);
}

/**
 * Runs jobs with a global concurrency limit and per-key locks. Pending jobs are
 * persisted; run progress is fanned out to subscribers (UI live logs).
 */
export class Scheduler {
  private pending: QueuedJob[] = [];
  private active = new Map<string, Active>();
  private unread = new UnreadHolders((l) => (this.o.onProblem ?? ((x: string) => console.error(x)))(l), (r) => this.isQueued(r)); // #2211
  /** Stop requests of active runs: the reason they stop with before their next step. Memory only. */
  private stopRequests = new Map<string, string>();
  private lastStartAt = new Date().toISOString();
  /** When a job that uses a story slot last started, also in a process before (a file beside the queue file); unset until one does (not the creation time). */
  private lastStoryStartAt: string | undefined;
  private pumpedAt?: string;
  /** Publishes what must not be cut (the restart guard); a reason stops the run before its step. */
  private stepGate?: () => string | undefined;
  private recent = new Map<string, Active>(); // finished, kept briefly for late subscribers
  /** Viewers of runs that are not running right now; attached when the run starts. */
  private pendingListeners = new Map<string, Set<(e: RunEvent) => void>>();
  /** Why a pending job waits for a user limit (memory only; rebuilt by every pump). */
  private limited = new Map<string, UserLimit>();
  /** When a group last got a slot (a sequence number, so two starts in one millisecond do not tie). Memory only. */
  private lastStartOf = new Map<string, number>();
  private startSeq = 0;
  /** When a workspace last got a story slot (shares startSeq). The workspace with the oldest start goes first. Memory only. */
  private lastStartOfWorkspace = new Map<string, number>();
  /** New runs this scheduler started that are still active: they count before and after their run.json exists. */
  private started = new Map<string, { account: string; day: string }>();
  /** Resumes of runs a restart stopped that are not saved in the queue file yet. Memory only. */
  private unsavedResumes = new Map<string, QueuedJob>();
  /** A resume saved ahead was taken out of memory, but the queue file still holds it: the next write of the file takes it out. */
  private removalUnsaved = false;

  private runIndex?: RunIndex;
  private startListeners = new Set<(runId: string) => void>();

  /** `fn` is called when a job starts, before the run emits anything. Returns an unsubscribe function. */
  onStarted(fn: (runId: string) => void): () => void {
    this.startListeners.add(fn);
    return () => void this.startListeners.delete(fn);
  }

  constructor(private o: SchedulerOptions) {
    this.readQueue();
    this.lastStoryStartAt = this.readStoryStart();
    queueMicrotask(() => {
      try {
        this.pump();
      } catch (e) {
        (this.o.onProblem ?? ((l) => console.error(l)))(`✘ the queue could not look for the next job: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  }

  /** Set until the promise of holdUntil() settles. */
  private holding = false;

  /** Starts nothing until `ready` settles: the server confirms its own start first. Call it right after the constructor. */
  holdUntil(ready: Promise<unknown>): void {
    this.holding = true;
    const release = () => {
      this.holding = false;
      try {
        this.pump();
      } catch {
        // the next queue change writes the file again
      }
    };
    ready.then(release, release);
  }

  /** The file beside the queue file that keeps the last story start over a restart. Undefined: no queue file. */
  private storyStartFile(): string | undefined {
    return this.o.queueFile ? `${this.o.queueFile}.story-start` : undefined;
  }

  /** The last story start of the process before, or undefined (no file, unreadable, not a time). Never throws. */
  private readStoryStart(): string | undefined {
    const file = this.storyStartFile();
    try {
      if (!file || !existsSync(file)) return undefined;
      const at = readFileSync(file, "utf8").trim();
      if (!Number.isNaN(Date.parse(at))) return at;
      this.storyStartProblem("the saved story start is not a time");
    } catch (e) {
      this.storyStartProblem(`the saved story start could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
    return undefined; // progress is unknown, not none: long-wait then judges a slot wait as it did before
  }

  /** Tells the operator that the story start could not be kept or read. Never throws. */
  private storyStartProblem(text: string): void {
    try {
      (this.o.onProblem ?? ((l) => console.error(l)))(`! ${text}; the monitor judges a waiting story without it`);
    } catch {
      // a report never breaks the queue
    }
  }

  /** Keeps the story start for the next process: a temporary file and a rename. A failed write only loses that, never the start of the job. */
  private saveStoryStart(at: string): void {
    const file = this.storyStartFile();
    if (!file) return;
    const tmp = `${file}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, at);
      renameSync(tmp, file);
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // the leftover file is overwritten by the next save; the job must start anyway
      }
      this.storyStartProblem(`the story start could not be saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The jobs of the queue file; no file means none. Throws when the file cannot be read or is not a list of jobs. */
  private queueFromFile(): QueuedJob[] {
    const file = this.o.queueFile;
    if (!file || !existsSync(file)) return [];
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("the queue file is not a list of jobs");
    return parsed as QueuedJob[];
  }

  /** At start: an unreadable queue file counts as empty. */
  private readQueue(): void {
    try {
      this.pending = this.queueFromFile();
    } catch {
      this.pending = [];
    }
  }

  /**
   * Reads the queue file again: another server may have changed it. Only while still held, so no job is replayed or lost.
   * Fails closed: when the file cannot be read, the jobs in memory stay as they are and this throws.
   */
  reload(): void {
    if (!this.holding) throw new Error("the queue can only be read again while it is held");
    this.pending = this.queueFromFile();
  }

  /** A run id that no queued, active or saved run uses. */
  private freeId(): string {
    for (let i = 0; i < ID_TRIES; i++) {
      const id = (this.o.newId ?? newRunId)();
      if (!this.isQueued(id) && !this.isActive(id) && !runIdTaken(this.o.runsDir, id)) return id;
    }
    throw new Error("could not make a free run id; try again");
  }

  /** The account that started a run, also while it is still queued. Undefined: no owner, or the run cannot be read. Never throws. */
  ownerOf(runId: string): string | undefined {
    try {
      // From the run index once it is ready: no run file is read.
      const owner = this.active.get(runId)?.summary?.owner ?? this.slimOf(runId)?.owner;
      if (typeof owner === "string") return owner;
    } catch {
      // a run.json that cannot be read has no owner
    }
    const q = [...this.pending, ...[...this.active.values()].map((a) => a.queued)].find((p) => p.runId === runId && p.job.kind === "run");
    return typeof q?.owner === "string" ? q.owner : undefined;
  }

  /** The workspace of a run, also while it is still queued (#817). "default" for an unknown run or an older one. Never throws. */
  workspaceOf(runId: string): string {
    try {
      const ws = this.active.get(runId)?.summary?.workspace ?? this.slimOf(runId)?.workspace; // from the run index: no run file is read
      if (validWorkspaceId(ws)) return ws;
    } catch {
      // a run.json that cannot be read has no workspace
    }
    try {
      const q = [...this.pending, ...[...this.active.values()].map((a) => a.queued)].find((p) => p.runId === runId);
      return q ? queuedWorkspace(q) : DEFAULT_WORKSPACE;
    } catch {
      return DEFAULT_WORKSPACE;
    }
  }

  /** The repository of a run: a stored run's `github_repo`, else the queued run job's. Read errors are not caught (the caller fails closed). */
  repoOf(runId: string): string | undefined {
    const v = this.get(runId)?.vars.github_repo;
    if (typeof v === "string" && v !== "") return v;
    const q = [...this.pending, ...[...this.active.values()].map((a) => a.queued)].find((p) => p.runId === runId && p.job.kind === "run");
    const r = q?.job.kind === "run" ? q.job.vars.github_repo : undefined;
    return typeof r === "string" && r !== "" ? r : undefined;
  }

  /** The repositories of the queued and active run jobs of an account. Read errors are not caught. */
  queuedRepos(owner: string): string[] {
    const out = new Set<string>();
    for (const p of [...this.pending, ...[...this.active.values()].map((a) => a.queued)]) {
      if (p.owner !== owner || p.job.kind !== "run") continue;
      const r = p.job.vars.github_repo;
      if (typeof r === "string" && r !== "") out.add(r);
    }
    return [...out];
  }

  /** New runs that started today per account, counted as the per-day limit counts them: every run folder plus runs just started in memory. */
  startedTodayByOwner(now = new Date()): Map<string, number> {
    const day = now.toDateString();
    const ids = new Map<string, Set<string>>();
    const add = (owner: string, id: string) => (ids.get(owner) ?? ids.set(owner, new Set()).get(owner)!).add(id);
    for (const b of this.rawBriefs()) {
      const t = new Date(b.startedAt);
      if (isRefinementRun(b.source) || Number.isNaN(t.getTime()) || t.toDateString() !== day) continue;
      add(b.owner ?? "", b.runId);
    }
    for (const [id, s] of this.started) if (s.day === day) add(s.account, id);
    return new Map([...ids].map(([o, s]) => [o, s.size]));
  }

  /** Saves an answer with a stopped run and queues its resume, in one synchronous step. The text goes to run.json only, as do the work item comments it came from. */
  answer(runId: string, text: string, by: string, meta: JobMeta = {}, comments?: string[], waitKey?: string): void {
    if ([text, by, ...(comments ?? [])].some((v) => v.includes("\u0000"))) throw new AnswerRefused("text", "the answer has characters that are not allowed");
    if (this.removedRun(runId)) throw new AnswerRefused("state", WORKSPACE_REMOVED);
    if (this.inRunsArchive(runId)) throw new AnswerRefused("state", RUN_IN_ARCHIVE);
    if (this.isActive(runId) || this.isQueued(runId)) throw new Error(`run ${runId} is already queued or running`);
    const save = () => {
      const holder = this.heldBy(runId);
      if (holder) throw new RunHeldError(holder);
      const { undo } = saveAnswer(this.o.runsDir, runId, text, by, comments, waitKey);
      try {
        this.put({ kind: "resume", runId }, meta);
      } catch (e) {
        // the job is not in the queue file and nothing started: take the answer back
        const i = this.pending.findIndex((p) => p.runId === runId);
        if (i >= 0) this.pending.splice(i, 1);
        undo(); // if this write fails too, the answer stays without a job; a later resume reads it
        throw e;
      }
    };
    // Under the run's state lock, which taking the driver lock needs too: no other process can start to drive the run
    // between the look at its holder, the write of the answer and (when the job fails) the old bytes going back.
    const dir = runDirOf(this.o.runsDir, runId);
    if (dir) withRunStateLock(dir, save);
    else save(); // no such run: saveAnswer refuses
    try {
      this.pump();
    } catch {
      // The answer and its job are saved: a queue write that fails now does not fail the call. The next queue change writes the file again.
    }
  }

  /**
   * Queues the resume of a run whose answer was saved but not resumed (a crash between the two), only while the run is still in the
   * round `waitKey` names, still stopped, and its last answer names `ref` and is newer than the stop. Returns "queued", or why not.
   */
  resumeAnswered(runId: string, waitKey: string, ref: string, meta: JobMeta = {}): string {
    if (this.removedRun(runId)) return WORKSPACE_REMOVED;
    if (this.inRunsArchive(runId)) return RUN_IN_ARCHIVE;
    if (this.isActive(runId) || this.isQueued(runId)) return "the run is already queued or running";
    const go = (): string => {
      const holder = this.heldBy(runId);
      if (holder) throw new RunHeldError(holder);
      const run = this.get(runId);
      const last = run?.answers?.at(-1);
      if (!run || run.status !== "stopped" || answerWaitKey(run) !== waitKey) return "the run went on since its answer was read";
      if (last?.round !== waitKey || !last.comments?.includes(ref)) return "the last answer is not the one of this reply";
      try {
        this.put({ kind: "resume", runId }, meta);
      } catch (e) {
        // the queue file was not written: the job leaves memory too, so the next check can queue it again
        const i = this.pending.findIndex((p) => p.runId === runId);
        if (i >= 0) this.pending.splice(i, 1);
        throw e;
      }
      return "queued";
    };
    const dir = runDirOf(this.o.runsDir, runId);
    const r = dir ? withRunStateLock(dir, go) : "no such run";
    if (r === "queued") {
      try {
        this.pump();
      } catch {
        // the job is saved; the next queue change writes the file again
      }
    }
    return r;
  }

  submit(job: Job, meta: JobMeta = {}): string {
    const runId = this.put(job, meta);
    this.pump();
    return runId;
  }

  /**
   * A run's variables are read once, when it is queued (#816): the repository the workspace was chosen for is the one the run
   * uses, even when the repository's settings change while the job waits. A refused run keeps the runner's own path, which
   * reads no folder settings. Never throws.
   */
  private freezeRunVars(job: Job, owner: string | undefined): Job {
    if (job.kind !== "run" || job.frozenVars) return job;
    try {
      if (workspaceRefused(job.flow.workspace, owner) ?? skillWriteRefused(job.flow.name, owner)) return job;
      return { ...job, vars: effectiveVars(job.flow, job.repo, job.vars), frozenVars: true };
    } catch {
      return job;
    }
  }

  /** True when the run was moved to runs-archive (read-only). Never throws. */
  inRunsArchive(runId: string): boolean {
    return isInRunsArchive(this.o.runsDir, runId);
  }

  /** True when the run belongs to a workspace that is not in the list any more: its saved run is read-only (#824). Never throws. */
  private removedRun(runId: string): boolean {
    try {
      return !knownWorkspace(queuedWorkspace({ workspace: this.get(runId)?.workspace }));
    } catch {
      return false;
    }
  }

  /** The workspace of a job (#816), decided once at queue time from its frozen variables. Never throws. */
  private workspaceFor(job: Job, given: string | undefined, owner: string | undefined): string {
    try {
      if (job.kind === "resume") return queuedWorkspace({ workspace: loadRun(this.o.runsDir, job.runId)?.workspace });
      if (validWorkspaceId(given)) return given;
      const vars = job.kind === "run" && job.frozenVars ? job.vars : effectiveVars(job.flow, job.repo, job.vars);
      return workspaceForJob({ githubRepo: vars.github_repo, owner, host: this.platformHostFor(vars.github_repo) });
    } catch {
      return DEFAULT_WORKSPACE;
    }
  }

  /** The listed host of the plugin platform a repository is on (#2008); undefined for GitHub, or when the config cannot be read. Never throws. */
  private platformHostFor(repo: string | undefined): string | undefined {
    try {
      return platformHostOf(this.o.config(), repo)?.host;
    } catch {
      return undefined;
    }
  }

  /** Checks a job, puts it into the queue and writes the queue file. Starts nothing. */
  private put(input: Job, meta: JobMeta): string {
    // the run is read here, before resumeRun: a record a cut-off write left damaged is put back first (#1657)
    if (input.kind === "resume") {
      try {
        recoverRunBeforeRead(this.o.runsDir, input.runId);
      } catch {
        // resumeRun tries again when the job starts, and reports it
      }
    }
    const job = this.freezeRunVars(input, meta.owner);
    const runId = job.kind === "run" ? this.freeId() : job.runId;
    if (job.kind === "resume" && (this.isActive(runId) || this.isQueued(runId))) throw new Error(`run ${runId} is already queued or running`);
    if (job.kind === "resume" && this.inRunsArchive(runId)) throw new Error(RUN_IN_ARCHIVE);
    // refused before it is queued; resumeRun takes the driver lock itself when the job starts
    const holder = job.kind === "resume" ? this.heldBy(runId) : undefined;
    if (holder) throw new RunHeldError(holder);
    const repoLock = this.repoLockFor(job);
    const { priority, storyAt, outsideShare, workspace: givenWorkspace, ...rest } = meta;
    const workspace = this.workspaceFor(job, givenWorkspace, meta.owner);
    // a workspace that is not in the list is read-only (#824)
    if (!knownWorkspace(workspace)) throw new Error(WORKSPACE_REMOVED);
    // the id is looked up here, once, and never taken from the caller: a file edited while the job waits keeps its id
    const flowId = job.kind === "run" && !this.o.localTest ? flowFileId(job.flow, job.repo) : undefined;
    const autonomy = levelAtQueue(job, job.kind === "run" ? this.platformHostFor(job.vars.github_repo ?? job.flow.vars?.github_repo) : undefined);
    const q: QueuedJob = {
      runId,
      job,
      ...rest,
      ...(autonomy ? { autonomy } : {}),
      ...(repoLock ? { repoLock } : {}),
      ...(flowId ? { flowId } : {}),
      ...(workspace !== DEFAULT_WORKSPACE ? { workspace } : {}),
      enqueuedAt: new Date().toISOString(),
      ...(priority ? { priority: true, ...(storyAt ? { storyAt } : {}), ...(outsideShare ? { outsideShare: true } : {}) } : {}),
    };
    this.enqueue(q);
    this.persist();
    return runId;
  }

  /** Priority jobs go in front of the others, the oldest story first; the rest keep the order they were queued in. */
  private enqueue(q: QueuedJob) {
    let i = 0;
    if (q.priority) {
      while (i < this.pending.length && this.pending[i]!.priority && storyTime(this.pending[i]!) <= storyTime(q)) i++;
    } else {
      i = this.pending.filter((p) => p.priority).length;
      while (i < this.pending.length && Date.parse(this.pending[i]!.enqueuedAt) <= Date.parse(q.enqueuedAt)) i++;
    }
    this.pending.splice(i, 0, q);
  }

  /** Moves a queued job into the priority block, or back out of it. False when nothing changed or the job is not queued. */
  setPriority(runId: string, priority: boolean, storyAt?: string, outsideShare = false): boolean {
    const i = this.pending.findIndex((p) => p.runId === runId);
    if (i < 0) return false;
    const q = this.pending[i]!;
    if (!!q.priority === priority && (!priority || (q.storyAt === storyAt && !!q.outsideShare === outsideShare))) return false;
    this.pending.splice(i, 1);
    delete q.priority;
    delete q.storyAt;
    delete q.outsideShare;
    if (priority) {
      q.priority = true;
      if (storyAt) q.storyAt = storyAt;
      if (outsideShare) q.outsideShare = true;
    }
    this.enqueue(q);
    this.persist();
    this.pump();
    return true;
  }

  /** "code:<owner/repo or local path>" for flows with one_per_repo, else undefined. */
  private repoLockFor(job: Job): string | undefined {
    let flow: Flow | undefined, vars: Record<string, string>, repo: string;
    if (job.kind === "run") ({ flow, vars, repo } = job);
    else {
      const s = loadRun(this.o.runsDir, job.runId);
      if (!s) return undefined;
      ({ flowDef: flow, vars, repo } = s);
    }
    if (!flow?.one_per_repo) return undefined;
    const gh = vars?.github_repo;
    return `code:${gh && gh !== "owner/repo" ? gh : resolve(repo)}`;
  }

  isActive(runId: string) {
    return this.active.has(runId);
  }

  /**
   * The process that drives this run when it is not a job of this scheduler: another process (`scf resume`), or a driver
   * this scheduler did not start. Undefined for an active run. Never throws.
   */
  heldBy(runId: string): DriverHolder | undefined {
    if (this.active.has(runId)) return undefined;
    try {
      const dir = runDirOf(this.o.runsDir, runId);
      return dir ? runDriverHolder(dir) : undefined;
    } catch {
      return undefined;
    }
  }

  isQueued(runId: string) {
    return this.pending.some((p) => p.runId === runId);
  }

  /** A copy of the job that waits in the queue for this run, or undefined. Read only. */
  queuedJob(runId: string): QueuedJob | undefined {
    const q = this.pending.find((p) => p.runId === runId);
    return q ? structuredClone(q) : undefined;
  }

  isLocked(lockKey: string) {
    return [...this.active.values()].some((a) => a.queued.lockKey === lockKey) || this.pending.some((p) => p.lockKey === lockKey);
  }

  /** `by`: who asked, for the evidence of the run; without it the cancel is the Foundry's own. */
  cancel(runId: string, by?: Actor): boolean {
    // the cancel is meant for the active run, not for the resume that was saved ahead of its end
    const running = this.active.get(runId);
    if (running?.savedAhead) this.dropSavedAhead(running);
    const i =this.pending.findIndex((p) => p.runId === runId);
    if (i >= 0) {
      const [job] = this.pending.splice(i, 1);
      this.persist();
      if (job?.asNewRun || job?.afterRun) this.cancelStopped(runId, by); // a queued retry, or a paused run that waits for its area: the cancel ends the run for good
      else if (job?.job.kind === "resume") this.cancelWaiting(runId, by); // a queued approval: the run no longer waits. A queued answer of a stopped run is only dropped: its answer stays and the run still waits for one
      return true;
    }
    const a = this.active.get(runId);
    if (!a) return !this.inRunsArchive(runId) && (this.cancelWaiting(runId, by) || this.cancelStopped(runId, by));
    // A run that stopped but is still finishing (its notification runs): the stop is saved, so cancel it like a stopped run.
    if (a.summary?.status === "stopped" && !a.controller.signal.aborted && this.cancelStopped(runId, by)) return true;
    a.cancelledBy ??= by;
    a.requeue = false;
    a.controller.abort();
    return true;
  }

  /** Asks an active run to stop before its next step (never during a merge). False when it is not active, is cancelled or ending, merges, or the reason is empty. */
  requestStop(runId: string, reason: string): boolean {
    const a = this.active.get(runId);
    const why = typeof reason === "string" ? reason.trim() : "";
    if (!a || !why || a.merging || a.controller.signal.aborted) return false;
    if (a.summary && (a.summary.status !== "running" || mergeStarted(a.summary, 0))) return false;
    this.stopRequests.set(runId, why);
    return true;
  }

  /**
   * The top-level step an active run is in, or undefined. It is recorded in `stopBefore`, in the same synchronous turn as the
   * engine's abort check: an abort made right after this answer lands before any later step starts.
   */
  currentStep(runId: string): string | undefined {
    const a = this.active.get(runId);
    return a ? (a.step ?? a.summary?.state?.next ?? undefined) : undefined;
  }

  /**
   * Stops these active runs for a restart (they end as interrupted and the watchers resume them). True when none of them is
   * active within timeoutMs. `resume` picks the jobs no watcher resumes: when such a run has ended as interrupted (also after
   * the timeout), a resume job with the same scheduling data is saved in the queue. Call drain() first, or it starts at once.
   * With `saveFirst` that job is saved at once, for a process that may be killed before the run ends; it is taken out again
   * when the run ends another way. Use it only when nothing starts any more (close()).
   */
  async interrupt(runIds: string[], timeoutMs = 60_000, o: { resume?: (job: QueuedJob) => boolean; saveFirst?: boolean } = {}): Promise<boolean> {
    const list = runIds.map((id) => this.active.get(id)).filter((a): a is Active => a !== undefined);
    if (!list.length) return true;
    for (const a of list) {
      const resume = o.resume?.(a.queued) === true;
      if (!a.controller.signal.aborted) a.controller.abort(RESTART_INTERRUPT);
      // a run that was cancelled before keeps its own reason and is not resumed
      if (resume && a.controller.signal.reason === RESTART_INTERRUPT) {
        a.requeue = true;
        if (o.saveFirst) this.saveAhead(a);
      }
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), timeoutMs);
      timer.unref();
    });
    const ok = await Promise.race([Promise.allSettled(list.map((a) => a.done)).then(() => true), timeout]);
    clearTimeout(timer);
    return ok && runIds.every((id) => !this.active.has(id));
  }

  /** Queues the resume of a run a restart stopped. Does nothing when one is queued already. A save that fails is kept and tried again by retryResumes(). */
  private requeueInterrupted(q: QueuedJob, log: (line: string) => void): void {
    if (this.isQueued(q.runId)) return;
    this.unsavedResumes.set(q.runId, q);
    if (!this.saveResumes()) log(`✘ the resume after the restart is not saved yet; the restart waits until it is`);
  }

  /** Saves the resumes of interrupted runs that could not be saved yet. True when none is left: only then may a restart go on. */
  retryResumes(): boolean {
    // a removal first: a resume that a person cancelled must not come back from the file
    return this.saveRemoval() && this.saveResumes();
  }

  /** Saves the resume of a run that is still active (interrupt() with `saveFirst`). A failed save is kept for retryResumes(). */
  private saveAhead(a: Active): void {
    const { runId, lockKey, source, owner, queuedBy, priority, storyAt, outsideShare, asNewRun, workspace, repoLock } = a.queued;
    if (this.isQueued(runId)) return;
    a.savedAhead = true;
    this.unsavedResumes.set(runId, a.queued);
    this.enqueue({
      runId, job: a.pause ? { kind: "resume", runId, healer: "rule", pause: a.pause } : { kind: "resume", runId, healer: "rule" }, lockKey, source, owner, queuedBy, priority, storyAt, outsideShare, asNewRun, workspace, repoLock,
      enqueuedAt: new Date().toISOString(),
    });
    this.saveResumes();
  }

  /**
   * Saves the resumes of the active runs that `resume` picks, before a stop waits for them: a process killed during the wait
   * keeps them. The runs go on; a run that ends with an outcome takes its resume out again. Returns the ids that were saved.
   */
  reserveResumes(resume: (job: QueuedJob) => boolean): string[] {
    const ids: string[] = [];
    for (const a of this.active.values()) {
      if (a.savedAhead || a.controller.signal.aborted || !resume(a.queued)) continue;
      this.saveAhead(a);
      if (a.savedAhead) ids.push(a.queued.runId);
    }
    return ids;
  }

  /** Takes a resume saved ahead out of the queue again: its run did not end as interrupted, or a person cancelled it. */
  private dropSavedAhead(a: Active): void {
    a.savedAhead = false;
    const { runId } = a.queued;
    this.unsavedResumes.delete(runId);
    const i = this.pending.findIndex((p) => p.runId === runId && p.job.kind === "resume");
    if (i < 0) return;
    this.pending.splice(i, 1);
    this.removalUnsaved = true;
    if (!this.saveRemoval()) (this.o.onProblem ?? ((l) => console.error(l)))(`✘ the queue file still holds the resume of ${runId}; it is taken out again before a restart`);
  }

  /** Writes the queue file again when a removal did not reach it yet. True when it is written (or nothing was to write). */
  private saveRemoval(): boolean {
    if (!this.removalUnsaved) return true;
    try {
      this.persist();
      return true;
    } catch {
      return false;
    }
  }

  private saveResumes(): boolean {
    for (const [runId, q] of this.unsavedResumes) {
      try {
        if (this.isQueued(runId)) this.persist(); // put() queues the job before it writes the file
        else {
          const { lockKey, source, owner, queuedBy, priority, storyAt, outsideShare, asNewRun, workspace, afterRun } = q;
          this.put({ kind: "resume", runId, healer: "rule" }, { lockKey, source, owner, queuedBy, priority, storyAt, outsideShare, asNewRun, workspace, ...(afterRun ? { afterRun } : {}) });
        }
      } catch (e) {
        // another process drives the run now: it is left to that process, and the restart does not wait for it
        if (!(e instanceof RunHeldError)) return false;
      }
      this.unsavedResumes.delete(runId);
    }
    return true;
  }

  /** Sets or removes the archive mark of a finished run. Refuses a run that is queued, active, running or waiting. */
  setArchived(runId: string, archived: boolean, by: string): ArchiveResult {
    if (this.removedRun(runId)) return "removed";
    if (this.inRunsArchive(runId)) return "stored";
    if (this.isActive(runId) || this.isQueued(runId)) return "busy";
    let s: RunSummary | undefined;
    try {
      s = this.get(runId);
    } catch {
      return "missing";
    }
    if (!s) return "missing";
    if (!["succeeded", "failed", "cancelled", "stopped"].includes(s.status)) return "busy";
    if ((typeof s.archivedAt === "string") === archived) return "same";
    if (!setRunArchived(runDirOf(this.o.runsDir, runId) ?? join(this.o.runsDir, runId), archived ? new Date().toISOString() : null, by)) {
      // Not written: look again. The file may be gone, or someone else already made the wanted state.
      let now: RunSummary | undefined;
      try {
        now = this.get(runId);
      } catch {
        return "missing";
      }
      if (!now) return "missing";
      if (["succeeded", "failed", "cancelled", "stopped"].includes(now.status) && (typeof now.archivedAt === "string") === archived) return "same";
      return "busy";
    }
    const summary = this.get(runId);
    if (summary) for (const fn of [...(this.recent.get(runId)?.listeners ?? []), ...(this.pendingListeners.get(runId) ?? [])]) fn({ type: "update", summary });
    return "done";
  }

  /**
   * Saves a stored `running` run whose process is gone as interrupted, and shows it to viewers. Refuses a run that is
   * active or queued here, or read-only. Returns the saved run, or undefined when nothing was written. Never throws.
   */
  markInterrupted(runId: string, o: { ownPidDead?: boolean } = {}): RunSummary | undefined {
    try {
      if (this.isActive(runId) || this.isQueued(runId) || this.inRunsArchive(runId) || this.removedRun(runId)) return undefined;
      if (!markRunInterrupted(runDirOf(this.o.runsDir, runId) ?? join(this.o.runsDir, runId), o)) return undefined;
      const summary = this.get(runId);
      if (summary) this.announce(summary);
      return summary;
    } catch {
      return undefined;
    }
  }

  /** The runs that are stored as running but are not active or queued here. From the run index: old runs are not read. */
  staleRunIds(): string[] {
    return this.rawBriefs().filter((b) => b.status === "running" && !this.isActive(b.runId) && !this.isQueued(b.runId)).map((b) => b.runId);
  }

  /** Cancel a run that waits for approval (no process runs for it). */
  private cancelWaiting(runId: string, by?: Actor): boolean {
    const summary = cancelWaitingRun(this.o.runsDir, runId, this.o.config(), by);
    if (!summary) return false;
    this.announce(summary);
    return true;
  }

  /** Cancel a run that stopped (no process runs for it). */
  private cancelStopped(runId: string, by?: Actor): boolean {
    const summary = cancelStoppedRun(this.o.runsDir, runId, this.o.config(), by);
    if (!summary) return false;
    this.announce(summary);
    return true;
  }

  /** Shows a run's new saved state to its viewers, also while the run is still finishing (its notify command runs). */
  private announce(summary: RunSummary) {
    const runId = summary.runId;
    const live = this.active.get(runId);
    if (live) live.summary = structuredClone(summary);
    // Viewers that watched the run while it was active are kept in `recent`; later ones are pending listeners.
    for (const fn of [...(live?.listeners ?? []), ...(this.recent.get(runId)?.listeners ?? []), ...(this.pendingListeners.get(runId) ?? [])]) fn({ type: "update", summary });
  }

  /** Sets the parked mark of a stopped or cancelled run. Refuses a run that is queued or active. */
  setParked(runId: string): boolean {
    if (this.isActive(runId) || this.isQueued(runId) || this.removedRun(runId) || this.inRunsArchive(runId)) return false;
    if (!setRunParked(runDirOf(this.o.runsDir, runId) ?? join(this.o.runsDir, runId), new Date().toISOString())) return false;
    const summary = this.get(runId);
    if (summary) for (const fn of [...(this.recent.get(runId)?.listeners ?? []), ...(this.pendingListeners.get(runId) ?? [])]) fn({ type: "update", summary });
    return true;
  }

  /** Takes the parked mark off again (a park that could not be finished on GitHub). Refuses a run that is queued or active. */
  clearParked(runId: string): boolean {
    if (this.isActive(runId) || this.isQueued(runId) || this.removedRun(runId) || this.inRunsArchive(runId)) return false;
    return clearRunParked(runDirOf(this.o.runsDir, runId) ?? join(this.o.runsDir, runId));
  }

  /**
   * Cancels the work of one account and returns the counts. Never pumps and never takes the account lock: it may run
   * inside withAuthLock. Queued jobs the account queued are dropped; with `stopWork` also the jobs for runs it owns,
   * its running runs are aborted and its runs that wait for approval are cancelled.
   */
  cancelAccount(accountId: string, opts: { stopWork?: boolean } = {}): AccountCancelCounts {
    const counts: AccountCancelCounts = { queued: 0, running: 0, waiting: 0 };
    const keep = this.pending.filter((q) => !(queuerOf(q) === accountId || (opts.stopWork && this.ownerOf(q.runId) === accountId)));
    counts.queued = this.pending.length - keep.length;
    if (counts.queued) {
      this.pending = keep;
      this.persist();
    }
    if (!opts.stopWork) return counts;
    for (const [runId, a] of this.active) {
      if (this.ownerOf(runId) !== accountId) continue;
      a.requeue = false; // also for a run that a restart is stopping right now
      if (a.controller.signal.aborted) continue;
      if (a.summary !== undefined && a.summary.status !== "running") continue;
      a.controller.abort();
      counts.running++;
    }
    for (const b of this.rawBriefs()) {
      if (b.status !== "waiting" || b.owner !== accountId || !/^[\w-]+$/.test(b.dirName)) continue;
      const live = this.active.get(b.dirName);
      if (live && live.summary?.status !== "waiting") continue; // a resume is running; the active step handled it
      try {
        const s = loadRun(this.o.runsDir, b.dirName);
        if (!s || s.runId !== b.dirName || s.owner !== accountId || s.status !== "waiting") continue;
        if (this.cancelWaiting(b.dirName)) counts.waiting++;
      } catch {
        // a run.json that cannot be read is left alone
      }
    }
    return counts;
  }

  /** Drops the queued jobs of accounts that are blocked or gone. Returns the accounts where something was dropped. */
  enforceAccounts(accounts: AccountInfo[]): AccountCancelled[] {
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const out: AccountCancelled[] = [];
    for (const id of new Set(this.pending.map(queuerOf))) {
      if (id === undefined) continue;
      const acc = byId.get(id);
      if (acc && !acc.blocked) continue;
      const c = this.cancelAccount(id);
      if (c.queued) out.push({ accountId: id, why: acc ? "blocked" : "deleted", ...c });
    }
    this.pump();
    return out;
  }

  queue() {
    const concurrency = this.o.config().concurrency;
    // A helper's cap (machine load, usage limits) holds back new runs only; see pump(). A cap of 0 holds the
    // architect runs and schedule chores too.
    const { cap, host, budget } = this.capNow(concurrency);
    const busy = this.slotsInUse();
    const capFull = busy >= cap && busy < concurrency;
    const zero = cap < 1 && concurrency >= 1;
    // #1453: the computer's budget counts every active job, so a pending job of any kind waits while it is full
    const hostFull = budget !== undefined && this.active.size >= budget;
    const bugsFull = this.bugShareFull(Math.min(concurrency, cap));
    const choreRun = [...this.active.values()].find((a) => isChoreRun(a.queued.source))?.queued.runId;
    // Asked for schedule runs only, at the time of the call. An account that cannot be read holds, as in pump().
    const accountHeld = (q: QueuedJob): boolean => {
      const id = queuerOf(q);
      if (id === undefined || !this.o.accountActive) return false;
      try {
        return !this.o.accountActive(id);
      } catch {
        return true;
      }
    };
    return {
      pending: this.pending.map(({ runId, lockKey, repoLock, source, enqueuedAt, job, priority, asNewRun }, i) => {
        const limit = this.limited.get(runId);
        const same = (q: QueuedJob) => (repoLock && q.repoLock === repoLock) || (lockKey && q.lockKey === lockKey);
        // The lock owner: an active job, else an earlier job in the queue that holds the same lock.
        const blocker = [...this.active.values()].find((a) => same(a.queued))?.queued ?? this.pending.slice(0, i).find(same);
        // a saved resume waits for the run that took its area, as pump() holds it (#2208)
        const waitRun = blocker?.runId ?? this.areaHolder(this.pending[i]!);
        const vars = job.kind === "run" ? job.vars : undefined;
        // a cap of 0, the computer's budget or the account holds a schedule run even while it waits for a lock (no `capped` or `limit` says so)
        const choreHeld = isChoreRun(source) && (zero || hostFull || accountHeld(this.pending[i]!));
        return {
          runId, lockKey, repoLock, source, enqueuedAt, kind: job.kind, waitingFor: waitRun,
          ...(this.paused ? { draining: true as const } : {}),
          ...(priority ? { priority: true as const } : {}),
          ...(limit ? { limit } : {}),
          // nothing but a helper's cap keeps this new run waiting: on purpose, not a queue that stands still
          ...((capFull && (job.kind === "run" || asNewRun) && (zero || !ownLane(source)) || hostFull) && !waitRun && !limit ? { capped: true as const } : {}),
          // one schedule run at a time on the machine: this one waits for the one that is working (not while something else holds it too)
          ...(choreRun && isChoreRun(source) && !waitRun && !choreHeld ? { afterChore: choreRun } : {}),
          ...(choreHeld ? { choreHeld: true as const } : {}),
          ...(!priority && !limit && this.priorityAhead(i, bugsFull) ? { behindPriority: true as const } : {}),
          // the queue's watchdog saw that it does not start, and no reason is known (#913)
          ...(this.stuck.has(runId) && !this.paused && !waitRun && !limit ? { stuck: true as const } : {}),
          ...(typeof vars?.chore_day === "string" ? { choreDay: vars.chore_day } : {}),
          githubRepo: vars?.github_repo, issue: vars?.issue,
          ...(typeof vars?.pr === "string" && vars.pr ? { pr: vars.pr } : {}),
          ...(typeof vars?.ci_run === "string" && vars.ci_run ? { ciRun: vars.ci_run } : {}),
          // a resume job carries no vars: the repository of the run it continues (kept apart from githubRepo, which marks a new run)
          ...(job.kind === "resume" ? { runRepo: this.repoOfRun(runId) } : {}),
          flow: job.kind === "run" ? job.flow.name : undefined,
          repo: job.kind === "run" ? job.repo : undefined, task: job.kind === "run" ? job.task : undefined,
        };
      }),
      active: [...this.active.values()].map((a) => {
        const cd = a.queued.job.kind === "run" ? a.queued.job.vars?.chore_day : undefined;
        const job = a.queued.job;
        const repo = (job.kind === "run" ? job.vars?.github_repo : undefined) ?? a.summary?.vars?.github_repo ?? (job.kind === "resume" ? this.repoOfRun(a.queued.runId) : undefined);
        return {
          runId: a.queued.runId, lockKey: a.queued.lockKey, repoLock: a.queued.repoLock, source: a.queued.source, ...(typeof cd === "string" ? { choreDay: cd } : {}),
          ...(a.queued.priority ? { priority: true as const } : {}),
          ...(repo ? { githubRepo: repo } : {}),
        };
      }),
      // the configured number; `cap` is there only while a helper's cap lowers it for new runs
      concurrency,
      ...(cap < concurrency ? { cap } : {}),
      // #1453: the computer's own limit is what holds (admin view only; ownQueue builds its own object)
      ...(host ? { host } : {}),
    };
  }

  private hostSize?: HostSize;

  /**
   * The number of new runs at once now: a helper's cap, and with `containers.runs` also what this computer holds (#1453).
   * `host` is set only when the computer's part is the one that holds. `budget` is the computer's limit on all active jobs
   * (every kind, resumes, architect runs and chores too; helper caps do not reach it); unset only with the switch off.
   */
  private capNow(concurrency: number): { cap: number; host?: { runs: number; why: string }; budget?: number } {
    const helper = runLimit(concurrency);
    const c = this.o.config().containers;
    if (c.runs !== "on") return { cap: helper };
    this.hostSize ??= (this.o.hostSize ?? readHostSize)();
    const h = hostRunCap({ ...this.hostSize, configured: concurrency, memoryMb: c.memory_mb, cpus: c.cpus });
    // With the switch on, the budget always holds, also when `concurrency` is the lowest part (a tie or a small number):
    // architect runs, chores and resumes count against it, so they cannot go past what the computer holds.
    if (h.by === "configured") return { cap: helper, budget: h.runs };
    if (h.runs > helper) return { cap: helper, budget: h.runs };
    return { cap: h.runs, host: { runs: h.runs, why: h.why }, budget: h.runs };
  }

  private stuck = new Set<string>();

  /** The jobs that do not start for no known reason; set by the queue's watchdog. */
  setStuck(runIds: readonly string[]): void {
    this.stuck = new Set(runIds);
  }

  /** Why each pending job is not started: what queue() names, the account, or a run another process drives. */
  holdReasons(): Map<string, HoldReason> {
    const chore = [...this.active.values()].some((a) => isChoreRun(a.queued.source));
    const why = (p: ReturnType<Scheduler["queue"]>["pending"][number]): HoldReason => {
      if (p.waitingFor || (chore && isChoreRun(p.source))) return "lock";
      if (p.limit) return "limit";
      if (p.capped) return "cap";
      try {
        const q = this.pending.find((x) => x.runId === p.runId)!;
        const id = queuerOf(q);
        if (id !== undefined && this.o.accountActive && !this.o.accountActive(id)) return "account";
        if (q.job.kind === "resume" && !q.job.from && !q.job.decision) {
          const b = this.rawBriefs().find((x) => x.runId === q.runId);
          if (b?.status === "running" && this.heldBy(b.dirName)) return "lock";
        }
      } catch {
        // a check that cannot be made names no reason
      }
      return "none";
    };
    return new Map(this.queue().pending.map((p) => [p.runId, why(p)]));
  }

  /** The repository of a run that a resume job continues, from the run index (no run file is read once it is ready). */
  private repoOfRun(runId: string): string | undefined {
    try {
      return this.active.get(runId)?.summary?.vars?.github_repo ?? this.slimOf(runId)?.vars?.github_repo;
    } catch {
      return undefined;
    }
  }

  /**
   * The slots the running jobs use. An architect run of a refinement session uses none: a person waits for it, it only
   * reads, and the account's own lock lets one of its architect runs work at a time. It starts past the configured number
   * and past a helper's cap, so a busy factory does not keep a person waiting; only a cap of 0 (no new run at all) holds
   * a new one. A schedule chore uses none either (see isChoreRun).
   */
  private slotsInUse(): number {
    let n = 0;
    for (const a of this.active.values()) if (!ownLane(a.queued.source)) n++;
    return n;
  }

  /** Do bug stories use their share of the slots (`bug_slots_percent`, at least one slot)? */
  private bugShareFull(slots: number): boolean {
    const percent = this.o.config().bug_slots_percent;
    if (percent >= 100) return false;
    const most = Math.max(1, Math.floor((slots * percent) / 100));
    let bugs = 0;
    for (const a of this.active.values()) if (a.queued.priority && !a.queued.outsideShare && !ownLane(a.queued.source)) bugs++;
    return bugs >= most;
  }

  /** Does a priority job in front of job `i` get the next free slot? One that waits for a busy lock does not hold anyone back. */
  private priorityAhead(i: number, full: boolean): boolean {
    const active = [...this.active.values()].map((a) => a.queued);
    const ws = queuedWorkspace(this.pending[i]!);
    return this.pending.slice(0, i).some((p) => p.priority && !(full && newBug(p)) && queuedWorkspace(p) === ws && !this.limited.has(p.runId) && !((p.lockKey && active.some((a) => a.lockKey === p.lockKey)) || (p.repoLock && active.some((a) => a.repoLock === p.repoLock))));
  }

  /** Wait for a run to finish (resolves immediately if it is not queued or running). */
  async wait(runId: string): Promise<RunSummary | undefined> {
    while (this.isQueued(runId)) await new Promise((r) => setTimeout(r, 200));
    return this.active.get(runId)?.done ?? loadRun(this.o.runsDir, runId);
  }

  async idle(): Promise<void> {
    while (this.pending.length || this.active.size) await new Promise((r) => setTimeout(r, 200));
  }

  /** Like get, but a run that may be there and cannot be looked up throws (#2029). */
  getStrict(runId: string): RunSummary | undefined {
    return this.active.get(runId)?.summary ?? this.markStale(loadRunStrict(this.o.runsDir, runId));
  }

  get(runId: string): RunSummary | undefined {
    return this.active.get(runId)?.summary ?? this.markStale(loadRun(this.o.runsDir, runId));
  }

  /** Like get, but the run.json is read with fs/promises. */
  async getAsync(runId: string): Promise<RunSummary | undefined> {
    const live = this.active.get(runId)?.summary;
    if (live) return live;
    return this.markStale(await loadRunAsync(this.o.runsDir, runId));
  }

  /**
   * Like `list(limit)` followed by a filter, but only the runs that match are read in full: a run.json is large, and a
   * thousand of them at once cost over a gigabyte. `match` sees the summary of each run, the newest first.
   */
  listWhere(match: (b: RunBrief) => boolean, limit = 1000): RunSummary[] {
    return this.newestWhere(match, limit).flatMap((b) => {
      try {
        return this.get(b.dirName) ?? [];
      } catch {
        return [];
      }
    });
  }

  /** The summaries of the newest `limit` runs that match, the newest first. Reads no run.json the run index holds. */
  newestWhere(match: (b: RunBrief) => boolean, limit = 1000): RunBrief[] {
    const briefs = new Map(this.rawBriefs().map((b) => [b.dirName, b]));
    return listAllRunIds(this.o.runsDir)
      .slice(0, limit)
      .flatMap(({ id, runsDir }) => {
        // a run the index has not seen yet (another process just made it) is read once, as the index would
        const b = briefs.get(id) ?? readIndexSlot(runsDir, id)?.entry?.brief;
        if (!b) return [];
        const live = this.liveBrief(b);
        return match(live) ? [live] : [];
      });
  }

  /**
   * Every run that matches, and how many run folders or listings could not be read (no brief: a run.json that is damaged, being written
   * or not accessible; a runs folder or workspace listing that failed).
   * A caller that must not miss a run (a retry that could restart work a person stopped) holds when `unreadable` is not 0.
   */
  runsMatching(match: (b: RunBrief) => boolean): { found: RunBrief[]; unreadable: number } {
    const briefs = new Map(this.rawBriefs().map((b) => [b.dirName, b]));
    const found: RunBrief[] = [];
    const listing = listAllRunIdsStrict(this.o.runsDir);
    let unreadable = listing.incomplete; // a folder or run.json that could not be looked at counts too: it may be the run asked for
    for (const { id, runsDir } of listing.runs) {
      const b = briefs.get(id) ?? readIndexSlot(runsDir, id)?.entry?.brief;
      if (!b) {
        unreadable += 1;
        continue;
      }
      const live = this.liveBrief(b);
      if (match(live)) found.push(live);
    }
    return { found, unreadable };
  }

  list(limit = 100): RunSummary[] {
    return listAllRunIds(this.o.runsDir)
      .slice(0, limit)
      .map(({ id }) => {
        try {
          return this.get(id);
        } catch {
          return undefined; // a run.json that cannot be read is left out, as in briefs()
        }
      })
      .filter((s): s is RunSummary => !!s);
  }

  /** A brief of every run, newest first (cheap: files are read again only when they changed). */
  briefs(): RunBrief[] {
    return this.rawBriefs().map((b) => this.liveBrief(b));
  }

  /** The same, reading in batches so the server keeps answering (for the monitor). */
  async briefsAsync(): Promise<RunBrief[]> {
    if (this.o.runIndex?.live && this.o.runIndex.ready) return this.briefs();
    return (await listRunBriefsAsync(this.o.runsDir)).map((b) => this.liveBrief(b));
  }

  private idx(): RunIndex {
    return (this.runIndex ??= this.o.runIndex ?? new RunIndex(this.o.runsDir, { live: false }));
  }

  /** The briefs as stored: from the run index once it is built, else from the files. */
  private rawBriefs(): RunBrief[] {
    const i = this.idx();
    return i.ready ? i.briefs() : listRunBriefs(this.o.runsDir);
  }

  /** False while the run index is still being built (only a live index builds). */
  runIndexReady(): boolean {
    return this.idx().ready;
  }

  /** True when the run index is built, its last pass read every run, and no run file was unreadable (#1766): only then does "no run" mean no run. */
  runIndexComplete(): boolean {
    const i = this.idx();
    return i.ready && i.readAll && i.unreadRuns.length === 0;
  }

  /** The newest `limit` runs as slim runs, from the run index. Never reads a run file once the index is ready. */
  slimRuns(limit = 100): SlimRun[] {
    const i = this.idx();
    const entries = i.ready ? i.entries() : listAllRunIds(this.o.runsDir).flatMap((e) => readIndexSlot(e.runsDir, e.id)?.entry ?? []);
    return entries.slice(0, limit).map((e) => this.slimOfEntry(e));
  }

  /** Every run that keeps a refusal by autonomy or a policy (#922), however old. */
  refusedRuns(): SlimRun[] {
    const i = this.idx();
    const entries = i.ready ? i.entries() : listAllRunIds(this.o.runsDir).flatMap((e) => readIndexSlot(e.runsDir, e.id)?.entry ?? []);
    return entries.filter((e) => e.slim.refused).map((e) => this.slimOfEntry(e));
  }

  /** One run by folder name as a slim run, from the index. Before the index is ready it reads the file, as get() does. */
  slimOf(dirName: string): SlimRun | undefined {
    const i = this.idx();
    if (!i.ready) return this.get(dirName);
    const e = i.entryOf(dirName);
    return e ? this.slimOfEntry(e) : undefined;
  }

  /** True when a run.json changed since `since` (ms) cannot be used: that run is missing from every list (#1274). */
  unreadableRunSince(since: number): boolean {
    const dirs = new Set(allRunsDirs(this.o.runsDir));
    for (const s of indexSlots()) if (!s.entry && s.mtimeMs >= since && dirs.has(s.runsDir)) return true;
    return false;
  }

  /** Resolves when the run index is built (at once without a live index). Request handlers wait here instead of reading files. */
  whenIndexReady(): Promise<void> {
    return this.idx().whenReady();
  }

  /** The live view of an index entry: the active run's summary, or an interrupted run marked failed (as markStale does). */
  private slimOfEntry(e: RunIndexEntry): SlimRun {
    const live = this.active.get(e.brief.runId)?.summary;
    if (live) return slimRunOf(live);
    const s = e.slim;
    // a run another process drives is running, not interrupted
    if (s.status !== "running" || this.active.has(s.runId) || this.heldBy(e.brief.dirName)) return s;
    return { ...s, status: "failed", reason: "interrupted — resume it to continue", finishedAt: s.finishedAt ?? e.brief.updatedAt };
  }

  /** The status of a run from the index (a queued or active run: its live status); undefined when there is no such run. */
  statusOf(runId: string): RunSummary["status"] | undefined {
    const live = this.active.get(runId)?.summary;
    if (live) return live.status;
    const b = this.rawBriefs().find((x) => x.runId === runId);
    return b ? this.liveBrief(b).status : undefined;
  }

  /** Spend of the runs that started today (local time), from the run index. */
  spentToday(now = new Date()): number {
    const i = this.idx();
    return i.ready ? i.spentToday(now) : spentToday(this.o.runsDir, now);
  }

  /** True when the account has a daily budget and today's spend of its runs has reached it. */
  ownerBudgetUsed(owner: string | undefined, now = new Date()): boolean {
    if (!owner) return false;
    const cap = this.userDailyBudget(owner);
    if (cap === undefined) return false;
    const i = this.idx();
    return (i.ready ? i.spentToday(now, owner) : spentTodayBy(this.o.runsDir, owner, now)) >= cap;
  }

  private liveBrief(b: RunBrief): RunBrief {
    // A queued or active run is never listed as archived (its resume clears the mark when it starts).
    if (b.archived && (this.active.has(b.runId) || this.isQueued(b.runId))) {
      const { archived: _archived, ...rest } = b;
      b = rest;
    }
    const live = this.active.get(b.runId)?.summary;
    if (live) return { ...b, status: live.status };
    // An interrupted run ended when its run.json was last written: a time that stays the same.
    return b.status === "running" && !this.active.has(b.runId) && !this.heldBy(b.dirName) ? { ...b, status: "failed" as const, finishedAt: b.finishedAt ?? b.updatedAt, interrupted: true } : b;
  }

  /**
   * Drops queued resumes (no `from`, no approval decision) of runs that ended in another process: a run that succeeded, or a
   * run that failed, stopped or was cancelled after the watcher queued the resume. Never writes a run.json. Returns the runs.
   */
  dropEndedResumes(which: (b: RunBrief) => boolean = () => true, watcherOnly = false): RunBrief[] {
    if (!this.pending.some((q) => q.job.kind === "resume")) return [];
    const briefs = new Map(this.rawBriefs().map((b) => [b.runId, b]));
    const dropped: RunBrief[] = [];
    for (const q of [...this.pending]) {
      if (q.job.kind !== "resume" || q.job.from || q.job.decision || this.active.has(q.runId) || (watcherOnly && !q.source?.startsWith("watcher "))) continue;
      const b = briefs.get(q.runId);
      if (!b || !which(b)) continue;
      const later = !!b.finishedAt && Date.parse(b.finishedAt) > Date.parse(q.enqueuedAt);
      const ended = b.status === "succeeded" || (["failed", "stopped", "cancelled"].includes(b.status) && !!q.source?.startsWith("watcher ") && later && !b.interrupted);
      if (!ended) continue;
      this.pending.splice(this.pending.indexOf(q), 1);
      this.limited.delete(q.runId);
      dropped.push(b);
    }
    if (dropped.length) this.persist();
    return dropped;
  }

  /** A "running" run.json with no live process was interrupted (e.g. the server died). */
  private markStale(s: RunSummary | undefined): RunSummary | undefined {
    if (s && s.status === "running" && !this.active.has(s.runId) && !runDriverHolder(s.runDir)) return { ...s, status: "failed", reason: "interrupted — resume it to continue", finishedAt: s.finishedAt ?? runUpdatedAt(s.runDir) ?? s.startedAt };
    return s;
  }

  /** Replays the log so far, then streams. Returns an unsubscribe function. */
  subscribe(runId: string, fn: (e: RunEvent) => void): () => void {
    const live = this.active.get(runId) ?? this.recent.get(runId);
    if (live) live.lines.forEach((line) => fn({ type: "log", line }));
    else {
      const s = loadRun(this.o.runsDir, runId);
      if (s) readLiveLog(s.runDir).forEach((line) => fn({ type: "log", line }));
    }
    const summary = this.get(runId);
    if (summary) fn({ type: "update", summary });
    if (live && this.active.has(runId)) {
      live.listeners.add(fn);
      return () => live.listeners.delete(fn);
    }
    // Not running now: stay subscribed, so a later resume (UI, CLI or watcher) streams to this viewer.
    const set = this.pendingListeners.get(runId) ?? new Set();
    set.add(fn);
    this.pendingListeners.set(runId, set);
    return () => {
      set.delete(fn);
      if (!set.size) this.pendingListeners.delete(runId);
    };
  }

  private persist() {
    if (!this.o.queueFile) {
      this.removalUnsaved = false;
      return;
    }
    mkdirSync(dirname(this.o.queueFile), { recursive: true });
    // write beside the file and rename, so a failed write leaves the old queue file whole
    const tmp = `${this.o.queueFile}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.pending, null, 2));
      renameSync(tmp, this.o.queueFile);
      // the file now holds the queue in memory, so a removal made before is in it too
      this.removalUnsaved = false;
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** Set while the server waits to restart: queued jobs stay saved and start in the new server. */
  private paused = false;

  /** From now on nothing starts. Active jobs go on; queued and newly submitted jobs wait in the queue file. */
  drain(): void {
    this.paused = true;
    this.stopCapTimer();
  }

  private restartPause?: RestartPause;

  /** While `p.active()`, each active run stops before its next top-level step; `p.resume` picks the runs that get a saved resume job. */
  setRestartPause(p: RestartPause | undefined): void {
    this.restartPause = p;
    this.areaWaitsUnread = p !== undefined;
    this.pump();
  }

  /** Set until the stopped runs were read once for lost area waits. */
  private areaWaitsUnread = false;

  /**
   * At start: a process that died after it saved a paused run as waiting for its code area, but before it queued the
   * resume, left nothing that goes on with the run (#1588). That resume is queued again from the stopped record. Called by
   * pump(), so never while the queue file belongs to another server (a held start).
   */
  private recoverAreaWaits(): void {
    const report = this.o.onProblem ?? ((l: string) => console.error(l));
    for (const b of this.briefs()) {
      if (b.status !== "stopped" || b.archived || this.active.has(b.runId) || this.isQueued(b.runId)) continue;
      try {
        const run = this.get(b.runId);
        // a removed workspace is read-only: a resume of it could never be saved, and would hold every restart
        if (!run || !knownWorkspace(queuedWorkspace(run))) continue;
        const { runId, source, owner, workspace } = run;
        this.resumeAfterArea({ runId, job: { kind: "resume", runId, healer: "rule" }, source, owner, workspace, enqueuedAt: new Date().toISOString() }, run, report);
      } catch (e) {
        report(`✘ could not look whether run ${b.runId} still waits for its code area: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** The `stopBefore` answer of a waiting restart, or undefined: the run goes on. Writes nothing. */
  private pauseAt(a: Active, stepId: string, first: boolean): string | undefined {
    // an approval decision is used before the run may be paused
    if (!this.restartPause || a.controller.signal.aborted || (first && a.queued.job.kind === "resume" && a.queued.job.decision)) return undefined;
    try {
      return this.restartPause.active() && !inOpenSequence(a.summary, stepId) ? RESTART_PAUSE : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Queues the resume of a run that is about to be paused, with the pause, when no watcher resumes it (#1588). It is queued
   * before run.json is written: a process that dies in between resumes the paused run from this job. False: not queued.
   */
  private savePause(a: Active, intent: RestartPauseIntent): boolean {
    try {
      if (!this.restartPause?.resume(a.queued, a.summary)) return true;
    } catch {
      return false;
    }
    const { runId } = a.queued;
    const before = a.savedAhead === true;
    a.pause = intent;
    if (before) {
      this.setPauseOnJob(runId, intent);
      this.unsavedResumes.set(runId, a.queued);
    } else {
      a.pauseOwnsSave = true;
      this.saveAhead(a);
    }
    if (this.unsavedResumes.has(runId) && !this.saveResumes()) {
      this.forgetPause(a); // the pause did not happen, and its write did not reach the file: only memory has it
      return false;
    }
    a.requeue = true;
    return true;
  }

  /** Takes a pause whose queue write failed out of memory again. */
  private forgetPause(a: Active): void {
    a.pause = undefined;
    a.requeue = false;
    if (a.pauseOwnsSave) {
      a.pauseOwnsSave = false;
      this.dropSavedAhead(a);
    } else {
      this.setPauseOnJob(a.queued.runId, undefined);
    }
  }

  /**
   * Takes a pause that was queued for a run out of the queue file again, because run.json could not be written. False when
   * the file could not be written: nothing is changed then, and the run must stay paused, or a later start would apply the
   * old pause to a run that went on.
   */
  private dropPause(a: Active): boolean {
    if (!a.pause) return true;
    const { runId } = a.queued;
    const saved = this.pending;
    if (a.pauseOwnsSave) this.pending = saved.filter((p) => p.runId !== runId || p.job.kind !== "resume");
    else {
      this.pending = [...saved];
      this.setPauseOnJob(runId, undefined);
    }
    try {
      this.persist();
    } catch {
      this.pending = saved;
      return false;
    }
    if (a.pauseOwnsSave) a.savedAhead = false;
    this.unsavedResumes.delete(runId);
    a.pauseOwnsSave = false;
    a.pause = undefined;
    a.requeue = false; // the run goes on, so an interruption later must not queue its resume again
    return true;
  }

  /** Sets (or clears) the pause of the queued resume of a run, in memory and in the next save of the queue. */
  private setPauseOnJob(runId: string, pause: RestartPauseIntent | undefined): void {
    const i = this.pending.findIndex((p) => p.runId === runId && p.job.kind === "resume");
    const job = this.pending[i]?.job;
    if (job?.kind === "resume") this.pending[i] = { ...this.pending[i]!, job: { ...job, pause } };
  }

  /**
   * A paused run that no watcher resumes found its code area taken: queue its resume for when the other run is done.
   * Without this nothing would ever go on with it.
   */
  private resumeAfterArea(q: QueuedJob, run: RunSummary, log: (line: string) => void): void {
    const holder = steppedAsideFor(run);
    try {
      if (!holder || !isPausedForUpdate(run) || !this.restartPause?.resume(q, run)) return;
    } catch {
      return;
    }
    if (this.isQueued(q.runId)) return;
    this.unsavedResumes.set(q.runId, { ...q, job: { kind: "resume", runId: q.runId, healer: "rule" }, afterRun: holder });
    if (!this.saveResumes()) log(`✘ the resume after the other run is not saved yet; a restart waits until it is`);
  }

  /**
   * Does the run that a resume waits for still work (and so hold its code area)?
   * A run.json that cannot be read or parsed, or a folder that cannot be looked at, counts as still working
   * until a later check reads it (#2208, #2211). It is reported once per failure period.
   */
  private stillHolds(q: QueuedJob): boolean {
    const id = q.afterRun;
    if (!id) return false;
    if (this.active.has(id) || markedRunning(id, queuedWorkspace(q))) return true;
    return this.unread.holds(q.runId, id, () => loadRunStrict(this.o.runsDir, id));
  }

  /**
   * The run a queued resume waits for while that run still works (its code area); undefined otherwise.
   * The same check pump() holds the job with, so the wait shown is the wait that holds it (#2208). Never throws.
   */
  private areaHolder(q: QueuedJob): string | undefined {
    try {
      return q.afterRun && this.stillHolds(q) ? q.afterRun : undefined;
    } catch {
      return q.afterRun;
    }
  }

  private areaTimer?: NodeJS.Timeout;

  private stopAreaTimer(): void {
    if (this.areaTimer) clearTimeout(this.areaTimer);
    this.areaTimer = undefined;
  }

  /** Set by close(): the scheduler starts nothing and holds no timer any more. */
  private closed = false;
  private capTimer?: NodeJS.Timeout;
  private monthTimer?: NodeJS.Timeout;
  private signInTimer?: NodeJS.Timeout;
  private diskTimer?: NodeJS.Timeout;
  /** The last reason a low disk held new runs, so the server log says it once per change. */
  private diskSaid?: string;
  private containersTimer?: NodeJS.Timeout;
  private containersSaid?: string;
  /** A check of the container service that new runs wait for is out. */
  private containersAsking = false;
  /** Set for the pump right after that check: its answer is used, however slow the computer is, so the queue moves. */
  private containersChecked = false;

  /** The server shuts down: nothing starts from now on, and no timer is left. Active jobs and the queue file are not touched. */
  close(): void {
    this.closed = true;
    this.stopCapTimer();
  }

  private stopCapTimer(): void {
    if (this.capTimer) clearTimeout(this.capTimer);
    this.capTimer = undefined;
    this.stopAreaTimer();
    this.stopMonthTimer();
    this.stopSignInTimer();
    if (this.diskTimer) clearTimeout(this.diskTimer);
    this.diskTimer = undefined;
    if (this.containersTimer) clearTimeout(this.containersTimer);
    this.containersTimer = undefined;
  }

  private stopSignInTimer(): void {
    if (this.signInTimer) clearTimeout(this.signInTimer);
    this.signInTimer = undefined;
  }

  private stopMonthTimer(): void {
    if (this.monthTimer) clearTimeout(this.monthTimer);
    this.monthTimer = undefined;
  }

  /** Ends a drain: queued jobs start again (a cancelled restart). */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.pump();
  }

  /** True when nothing starts on purpose: a restart or export waits, or an import is not confirmed. */
  get draining(): boolean {
    return this.paused || !!this.o.importPaused?.();
  }

  /** Problems already reported, so a job that fails its check at every pump is logged once. */
  private reported = new Set<string>();

  private problem(q: QueuedJob, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    const key = `${q.runId} ${msg}`;
    if (this.reported.has(key)) return;
    if (this.reported.size > 1000) this.reported.clear();
    this.reported.add(key);
    (this.o.onProblem ?? ((l) => console.error(l)))(`✘ the queue holds job ${q.runId}: its checks failed: ${msg}`);
  }

  /** Looks at the queue again, after something outside it stopped holding it. */
  kick(): void {
    this.pump();
  }

  private pump() {
    if (this.paused || this.closed || this.holding || this.o.importPaused?.()) return;
    if (this.areaWaitsUnread) {
      this.areaWaitsUnread = false;
      this.recoverAreaWaits();
    }
    // Helper processes (load governor, limit forecaster) may lower the number for a while. Their cap holds back new
    // runs only: a run that already started may hold the turn to merge or a file area that the others wait for, so
    // keeping it out of a slot would stop everything. Resumes are bound by the configured number alone. A cap of 0
    // holds every new run, also architect runs and schedule chores; resumes go on.
    const limit = this.o.config().concurrency;
    const { cap: capped, budget } = this.capNow(limit);
    // #1453: the computer's budget holds every start, architect runs, chores and resumes too; the loops below stop when it is full
    const hostFull = () => budget !== undefined && this.active.size >= budget;
    // A queued resume of a run that ended in another process is dropped; one whose run another process drives now waits.
    const resumeHold = new Set<string>();
    if (this.pending.some((q) => q.job.kind === "resume" && !q.job.from && !q.job.decision)) {
      this.dropEndedResumes((b) => b.status === "succeeded", true);
      const byId = new Map(this.rawBriefs().map((b) => [b.runId, b]));
      for (const q of this.pending) {
        const b = q.job.kind === "resume" && !q.job.from && !q.job.decision ? byId.get(q.runId) : undefined;
        if (b && b.status === "running" && this.heldBy(b.dirName))resumeHold.add(q.runId);
      }
    }
    const states = new Map<string, boolean>();
    const held = (q: QueuedJob) => {
      if (resumeHold.has(q.runId)) return true;
      const id = queuerOf(q);
      if (id === undefined || !this.o.accountActive) return false;
      let ok = states.get(id);
      if (ok === undefined) {
        try {
          ok = this.o.accountActive(id);
        } catch {
          ok = false;
        }
        states.set(id, ok);
      }
      return !ok;
    };
    for (const id of [...this.started.keys()]) if (!this.active.has(id)) this.started.delete(id);

    // The account of a job: the owner of a new run, the owner of the run for a resume. No account: not limited.
    const accounts = new Map<string, string | undefined>();
    const accountOf = (q: QueuedJob): string | undefined => {
      if (!accounts.has(q.runId)) accounts.set(q.runId, q.job.kind === "run" ? q.owner : this.ownerOf(q.runId));
      return accounts.get(q.runId);
    };
    const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 1;
    const limits = new Map<string, { maxConcurrent?: number; maxRunsPerDay?: number; dailyBudgetUsd?: number }>();
    const spends = new Map<string, number>();
    const spent = (acc: string): number => {
      let v = spends.get(acc);
      if (v === undefined) {
        try {
          v = this.o.spentTodayBy?.(acc) ?? spentTodayBy(this.o.runsDir, acc);
        } catch {
          v = 0;
        }
        if (!Number.isFinite(v)) v = 0;
        spends.set(acc, v);
      }
      return v;
    };
    const limitsOf = (acc: string) => {
      let l = limits.get(acc);
      if (!l) {
        try {
          l = this.o.userLimits?.(acc) ?? {};
        } catch {
          l = {};
        }
        limits.set(acc, l);
      }
      return l;
    };
    // Architect runs and chores are not counted as new runs of the day.
    const countable = (q: QueuedJob) => q.job.kind === "run" && !ownLane(q.source);
    const activeOf = (acc: string) => [...this.active.values()].filter((a) => (a.account ?? a.summary?.owner) === acc).length;
    const groupActive = (g: string) => [...this.active.values()].filter((a) => a.group === g).length;
    let briefs: RunBrief[] | undefined;
    const startedNow = new Map<string, number>();
    const baselines = new Map<string, number>();
    const todayCount = (acc: string): number => {
      if (this.o.startedToday) {
        // The baseline is read once per account per pump: a counter that reads run files would otherwise include runs started in this pump.
        let base = baselines.get(acc);
        if (base === undefined) {
          try {
            base = this.o.startedToday(acc);
          } catch {
            base = 0;
          }
          if (!Number.isFinite(base)) base = 0;
          baselines.set(acc, base);
        }
        return base + (startedNow.get(acc) ?? 0);
      }
      briefs ??= this.rawBriefs();
      const now = new Date();
      const ids = runIdsStartedToday(briefs, acc, now);
      // counted by run id, so a run that is in both the files and `started` counts once
      for (const [id, s] of this.started) if (s.account === acc && s.day === now.toDateString()) ids.add(id);
      return ids.size;
    };
    // The project of a job and its owner: a new run's vars, a resume's run file. Cached per pump.
    const projects = new Map<string, { ref: ProjectRef; owner?: string } | undefined>();
    const projectOf = (q: QueuedJob) => {
      if (!projects.has(q.runId)) {
        let v: { ref: ProjectRef; owner?: string } | undefined;
        try {
          if (q.job.kind === "run") {
            const ref = projectOfVars(q.job.vars);
            v = ref ? { ref, owner: q.owner } : undefined;
          } else {
            const run = loadRun(this.o.runsDir, q.runId);
            const ref = projectOfVars(run?.vars);
            v = ref ? { ref, owner: run?.owner ?? q.owner } : undefined;
          }
        } catch {
          v = undefined;
        }
        projects.set(q.runId, v);
      }
      return projects.get(q.runId);
    };
    const projectSpends = new Map<string, number>();
    const projectOver = (q: QueuedJob): boolean => {
      const p = projectOf(q);
      if (!p) return false;
      const cap = this.projectDailyBudget(p.ref, p.owner);
      if (cap === undefined) return false;
      const key = JSON.stringify(p.ref);
      let v = projectSpends.get(key);
      if (v === undefined) {
        try {
          v = this.o.spentTodayByProject?.(p.ref) ?? spentTodayByProject(this.o.runsDir, p.ref);
        } catch {
          v = 0;
        }
        if (!Number.isFinite(v)) v = 0;
        projectSpends.set(key, v);
      }
      return v >= cap;
    };
    // Workspace limits (#819). "default" and evals have none; nothing is asked for them. Cached per pump.
    const wsLimitCache = new Map<string, Readonly<WorkspaceLimits>>();
    const wsLimits = (ws: string): Readonly<WorkspaceLimits> => {
      if (ws === DEFAULT_WORKSPACE || this.o.localTest) return {};
      let l = wsLimitCache.get(ws);
      if (!l) {
        try {
          l = (this.o.workspaceLimits ?? workspaceLimitsOf)(ws) ?? {};
        } catch {
          l = {};
        }
        wsLimitCache.set(ws, l);
      }
      return l;
    };
    const wsActive = (ws: string) => [...this.active.values()].filter((a) => queuedWorkspace(a.queued) === ws).length;
    const wsSpends = new Map<string, number>();
    const wsBudgetOver = (ws: string): boolean => {
      const cap = wsLimits(ws).monthly_budget_usd;
      if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) return false;
      try {
        if (!this.o.config().cost_limits) return false;
      } catch {
        return false;
      }
      let v = wsSpends.get(ws);
      if (v === undefined) {
        try {
          v = this.o.spentThisMonthByWorkspace?.(ws) ?? spentThisMonthByWorkspace(this.o.runsDir, ws);
        } catch {
          v = Infinity; // a spend that cannot be read holds the work (fail closed)
        }
        if (typeof v !== "number" || Number.isNaN(v)) v = Infinity;
        wsSpends.set(ws, v);
      }
      return v >= cap;
    };
    // The monthly budget of the whole install (#786): every pending job waits, chores too. Looked at once per pump.
    let installCap: boolean | undefined;
    const installOver = (): boolean => {
      if (installCap !== undefined) return installCap;
      installCap = false;
      if (this.o.localTest) return false;
      try {
        const c = this.o.config();
        const cap = c.limits?.monthly_budget_usd;
        if (!c.cost_limits || typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) return false;
        const v = this.o.spentThisMonth?.() ?? spentThisMonth(this.o.runsDir);
        installCap = typeof v !== "number" || Number.isNaN(v) || v >= cap;
      } catch {
        installCap = true; // a spend that cannot be read holds the work (fail closed)
      }
      return installCap;
    };
    /** The workspace limit that holds a job, if any. Chores are held by it too (they count as active jobs of the workspace). */
    const wsHold = (q: QueuedJob): "workspace" | "workspace_budget" | undefined => {
      const ws = queuedWorkspace(q);
      if (ws === DEFAULT_WORKSPACE || this.o.localTest) return undefined;
      const max = wsLimits(ws).max_concurrent;
      if (valid(max) && wsActive(ws) >= max) return "workspace";
      return wsBudgetOver(ws) ? "workspace_budget" : undefined;
    };
    // No AI sign-in: jobs with a Claude step wait. Asked once per pump; a job's flow is only looked at while it is missing.
    let missing: boolean | undefined;
    const noSignIn = (): boolean => {
      if (missing !== undefined) return missing;
      missing = false;
      try {
        if (!this.o.localTest) missing = this.o.aiSignIn?.missing() ?? false;
      } catch {
        missing = false;
      }
      return missing;
    };
    const claudeJobs = new Map<string, boolean>();
    const signInHold = (q: QueuedJob): boolean => {
      if (!noSignIn()) return false;
      let needs = claudeJobs.get(q.runId);
      if (needs === undefined) {
        try {
          // Claude steps with a shared AI account (#1378) do not use the Foundry's own sign-in
          if (q.job.kind === "run") {
            // the owner as runFlow picks it
            const owner = q.owner ?? (isRefinementRun(q.source) ? undefined : defaultOwner());
            needs = !(this.o.aiAccountsOf ?? aiAccountIdsOf)(owner)?.claude
              && needsClaudeSignIn(q.job.flow, this.o.config(), q.job.repo, undefined, undefined, undefined, roleSpecs(this.o.config(), q.job.vars.github_repo));
          } else {
            const run = loadRun(this.o.runsDir, q.runId);
            needs = !!run?.flowDef && !run.aiAccounts?.claude && needsClaudeSignIn(run.flowDef, this.o.config(), run.repo, undefined, undefined, undefined, runRoles(run));
          }
        } catch {
          needs = false;
        }
        claudeJobs.set(q.runId, needs);
      }
      return needs;
    };
    // Low disk space: a new run does not start (it would clone a repository and write logs). Asked once per pump.
    let diskWhy: string | undefined | null = null;
    const lowDisk = (): string | undefined => {
      if (diskWhy !== null) return diskWhy;
      try {
        diskWhy = this.o.localTest ? undefined : this.o.lowDisk?.();
      } catch {
        diskWhy = undefined;
      }
      return diskWhy;
    };
    const diskHold = (q: QueuedJob): boolean => q.job.kind === "run" && !!lowDisk();
    // The run container service or Docker is down: a new run would fail. Asked once per pump.
    let containersWhy: string | undefined | null = null;
    const containersDown = (): string | undefined => {
      if (containersWhy !== null) return containersWhy;
      try {
        containersWhy = this.o.localTest ? undefined : this.o.containerService?.down();
      } catch {
        containersWhy = undefined;
      }
      return containersWhy;
    };
    // The one retry after an outage (#1600) is held like a new run: started during another outage, it would be used up.
    const needsService = (q: QueuedJob): boolean => q.job.kind === "run" || !!q.job.dependencyRetry;
    const containersHold = (q: QueuedJob): boolean => needsService(q) && !!containersDown();
    // The last answer is too old to start on: new runs wait, without a named limit, for the check asked here.
    let stale = false;
    try {
      stale = !this.o.localTest && !this.containersChecked && !!this.o.containerService?.stale?.();
    } catch {
      stale = false;
    }
    const checkWait = (q: QueuedJob): boolean => stale && needsService(q) && !containersDown();
    if (this.pending.some(checkWait)) this.askContainers();
    const limitOf = (q: QueuedJob): UserLimit | undefined => {
      if (diskHold(q)) return "disk";
      if (containersHold(q)) return this.o.containerService?.dockerDown?.() ? "docker" : "containers";
      if (signInHold(q)) return "sign_in";
      const acc = accountOf(q);
      if (acc && this.o.userLimits) {
        const l = limitsOf(acc);
        // a schedule run is not held by the account's runs at once (the chore lane starts it anyway): reporting it would hide the real hold
        if (!isChoreRun(q.source) && valid(l.maxConcurrent) && activeOf(acc) >= l.maxConcurrent) return "concurrent";
        if (countable(q) && valid(l.maxRunsPerDay) && todayCount(acc) >= l.maxRunsPerDay) return "per_day";
        const cap = this.userDailyBudget(acc);
        if (cap !== undefined && spent(acc) >= cap) return "budget";
      }
      return wsHold(q) ?? (installOver() ? "install_budget" : undefined) ?? (projectOver(q) ? "project" : undefined);
    };
    const locked = (q: QueuedJob) => {
      // a saved resume never starts while its run is still active, nor while the run it waits for works
      if (this.active.has(q.runId) || this.stillHolds(q)) return true;
      const active = [...this.active.values()].map((a) => a.queued);
      return !!((q.lockKey && active.some((a) => a.lockKey === q.lockKey)) || (q.repoLock && active.some((a) => a.repoLock === q.repoLock)));
    };
    // One job whose check throws is held and reported once; it never stops the other jobs (#913).
    const safely = <T>(q: QueuedJob, check: () => T, onError: T = false as T): T => {
      try {
        return check();
      } catch (e) {
        this.problem(q, e);
        return onError;
      }
    };
    const keyOf = (q: QueuedJob): [number, number] => {
      const g = accountOf(q) ?? "";
      return [groupActive(g), this.lastStartOf.get(g) ?? 0];
    };

    // Architect runs first: they take no slot (see slotsInUse), only their lock, the account's state and its limits hold them
    // (and a cap of 0, for a new one).
    for (const q of this.pending.filter((p) => isRefinementRun(p.source))) {
      if (!safely(q, () => !(locked(q) || held(q) || checkWait(q) || limitOf(q))) || (capped < 1 && q.job.kind === "run") || hostFull()) continue;
      const account = accountOf(q);
      const group = account ?? "";
      this.pending.splice(this.pending.indexOf(q), 1);
      this.lastStartOf.set(group, ++this.startSeq);
      this.start(q, account, group);
    }

    // Then one schedule chore at a time on the whole machine, in queue order (the order of their scheduled times). A chore
    // takes no story slot and does not wait for stories or a helper's cap; only its lock, the account's state and the
    // account's daily budget hold it. A concurrency of 0 (nothing starts) holds it too, and so does a cap of 0 for a new one.
    if (limit >= 1 && !hostFull() && ![...this.active.values()].some((a) => isChoreRun(a.queued.source))) {
      const q = this.pending.find((p) => isChoreRun(p.source) && !(capped < 1 && p.job.kind === "run") && safely(p, () => !locked(p) && !held(p) && !signInHold(p) && limitOf(p) !== "budget" && !diskHold(p) && !containersHold(p) && !checkWait(p) && !wsHold(p) && !installOver() && !projectOver(p)));
      if (q) {
        const account = accountOf(q);
        this.pending.splice(this.pending.indexOf(q), 1);
        this.lastStartOf.set(account ?? "", ++this.startSeq);
        this.start(q, account, account ?? "");
      }
    }

    while (this.slotsInUse() < limit && !hostFull()) {
      const full = this.slotsInUse() >= capped;
      const ready = this.pending.filter((q) => !ownLane(q.source) && !(full && (q.job.kind === "run" || q.asNewRun)) && safely(q, () => !locked(q) && !held(q) && !checkWait(q) && !limitOf(q)));
      if (!ready.length) break;
      // Bug stories that have their share leave the slot to other work. With nothing else ready, a bug takes it.
      const others = this.bugShareFull(Math.min(limit, capped)) ? ready.filter((q) => !newBug(q)) : [];
      const open = others.length ? others : ready;
      // The workspace whose last start is oldest has the turn (one that never started: 0; a tie goes to the earlier entry).
      // Inside it: priority block first, then the group with the fewest active runs, then the oldest last start, then queue order.
      let turn = queuedWorkspace(open[0]!);
      for (const q of open) if ((this.lastStartOfWorkspace.get(queuedWorkspace(q)) ?? 0) < (this.lastStartOfWorkspace.get(turn) ?? 0)) turn = queuedWorkspace(q);
      const mine = open.filter((q) => queuedWorkspace(q) === turn);
      const pool = mine.some((q) => q.priority) ? mine.filter((q) => q.priority) : mine;
      let best = pool[0]!;
      let bestKey = keyOf(best);
      for (const q of pool.slice(1)) {
        const key = keyOf(q);
        if (key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
          best = q;
          bestKey = key;
        }
      }
      const account = accountOf(best);
      const group = account ?? "";
      this.pending.splice(this.pending.indexOf(best), 1);
      this.lastStartOf.set(group, ++this.startSeq);
      this.lastStartOfWorkspace.set(turn, this.startSeq);
      this.start(best, account, group);
      if (countable(best)) {
        // A run nobody owned falls to the first admin inside runFlow: it counts for that account but keeps its own group.
        const a = this.active.get(best.runId);
        let acc = account;
        if (!acc) {
          try {
            acc = a?.summary?.owner ?? loadRun(this.o.runsDir, best.runId)?.owner;
          } catch {
            acc = undefined;
          }
          if (acc && a) a.account = acc;
        }
        if (acc) {
          this.started.set(best.runId, { account: acc, day: new Date().toDateString() });
          startedNow.set(acc, (startedNow.get(acc) ?? 0) + 1);
        }
      }
    }
    this.limited = new Map();
    if (this.o.userLimits || this.o.projectDailyBudget || this.o.workspaceLimits || installOver() || noSignIn() || (this.pending.length > 0 && (!!lowDisk() || !!containersDown())) || this.pending.some((q) => queuedWorkspace(q) !== DEFAULT_WORKSPACE)) {
      for (const q of this.pending) {
        const l = safely(q, () => (held(q) ? undefined : limitOf(q)), undefined);
        if (l) this.limited.set(q.runId, l);
      }
    }
    // A cap ends without an event: at 0 nothing runs, so no run that ends calls pump(). Look again from time to time
    // while a cap holds jobs back. Armed before persist(), so a failed write cannot lose it.
    if (capped < limit && this.pending.length) {
      if (!this.capTimer) {
        this.capTimer = setTimeout(() => {
          this.capTimer = undefined;
          try {
            this.pump();
          } catch {
            // the next queue change writes the file again
          }
        }, this.o.capRecheckMs ?? CAP_RECHECK_MS);
        this.capTimer.unref();
      }
    } else if (this.capTimer) {
      clearTimeout(this.capTimer);
      this.capTimer = undefined;
    }
    // A monthly budget ends without an event: with nothing active no run ends, so nothing calls pump() when the month changes.
    if ([...this.limited.values()].some((l) => l === "workspace_budget" || l === "install_budget")) {
      if (!this.monthTimer) {
        const now = this.o.now?.() ?? new Date();
        const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
        const ms = this.o.monthRecheckMs ?? Math.min(12 * 3_600_000, Math.max(1000, next - now.getTime() + 1000));
        this.monthTimer = setTimeout(() => {
          this.monthTimer = undefined;
          try {
            this.pump();
          } catch {
            // the next queue change writes the file again
          }
        }, ms);
        this.monthTimer.unref();
      }
    } else this.stopMonthTimer();
    // A sign-in set by another process (`scf auth set-token`) sends no event either.
    if ([...this.limited.values()].includes("sign_in")) {
      if (!this.signInTimer) {
        this.signInTimer = setTimeout(() => {
          this.signInTimer = undefined;
          try {
            this.o.aiSignIn?.recheck();
          } catch {
            // looked at again next time
          }
          try {
            this.pump();
          } catch {
            // the next queue change writes the file again
          }
        }, this.o.signInRecheckMs ?? SIGN_IN_RECHECK_MS);
        this.signInTimer.unref();
      }
    } else this.stopSignInTimer();
    // Free space comes back without an event of the queue (a clean-up, a person): look again from time to time.
    const why = this.pending.length ? lowDisk() : undefined;
    if (why !== this.diskSaid) {
      this.diskSaid = why;
      if (why) (this.o.onProblem ?? ((l) => console.error(l)))(`✘ no new run starts: ${why}`);
    }
    if ([...this.limited.values()].includes("disk")) {
      if (!this.diskTimer) {
        this.diskTimer = setTimeout(() => {
          this.diskTimer = undefined;
          try {
            this.pump();
          } catch {
            // the next queue change writes the file again
          }
        }, this.o.diskRecheckMs ?? DISK_RECHECK_MS);
        this.diskTimer.unref();
      }
    } else if (this.diskTimer) {
      clearTimeout(this.diskTimer);
      this.diskTimer = undefined;
    }
    // A run of another process (or a marker that is left over) frees its area without an event: look again.
    if (this.pending.some((q) => q.afterRun)) {
      if (!this.areaTimer) {
        this.areaTimer = setTimeout(() => {
          this.areaTimer = undefined;
          try {
            this.pump();
          } catch {
            // the next queue change writes the file again
          }
        }, this.o.areaRecheckMs ?? AREA_RECHECK_MS);
        this.areaTimer.unref();
      }
    } else this.stopAreaTimer();
    // The container service comes back without an event of the queue: ask it again from time to time.
    const down = this.pending.length ? containersDown() : undefined;
    if (down !== this.containersSaid) {
      this.containersSaid = down;
      if (down) (this.o.onProblem ?? ((l) => console.error(l)))(`✘ no new run starts: ${down}`);
    }
    if ([...this.limited.values()].some((l) => l === "containers" || l === "docker")) {
      if (!this.containersTimer) {
        this.containersTimer = setTimeout(() => {
          this.containersTimer = undefined;
          this.askContainers();
        }, this.o.containersRecheckMs ?? CONTAINERS_RECHECK_MS);
        this.containersTimer.unref();
      }
    } else if (this.containersTimer) {
      clearTimeout(this.containersTimer);
      this.containersTimer = undefined;
    }
    this.pumpedAt = new Date().toISOString();
    this.persist();
  }

  /** Asks the container service again, then looks at the queue. One question at a time. */
  private askContainers(): void {
    const service = this.o.containerService;
    if (!service || this.containersAsking) return;
    this.containersAsking = true;
    const again = () => {
      this.containersAsking = false;
      this.containersChecked = true;
      try {
        this.pump();
      } catch {
        // the next queue change writes the file again
      } finally {
        this.containersChecked = false;
      }
    };
    void Promise.resolve()
      .then(() => service.recheck())
      .then(again, again);
  }

  /** The daily budget of an account, or undefined: no limits source, cost limits off, no valid value. Never throws. */
  userDailyBudget(accountId: string): number | undefined {
    try {
      if (!this.o.userLimits || !this.o.config().cost_limits) return undefined;
      const cap = this.o.userLimits(accountId)?.dailyBudgetUsd;
      return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The daily cap in USD of a project (#792), or undefined: cost limits off, no source (CLI, evals) or no valid value. Never throws.
   * The override option wins; else the repository records give it, but only when the server set a `userLimits` source.
   */
  projectDailyBudget(project: ProjectRef, owner?: string): number | undefined {
    try {
      const cfg = this.o.config();
      if (!cfg.cost_limits) return undefined;
      let cap: number | undefined;
      if (this.o.projectDailyBudget) cap = this.o.projectDailyBudget(project, owner);
      else if (this.o.userLimits) cap = storedProjectBudget(project, owner, cfg.simple_project_daily_budget_usd || undefined);
      return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap : undefined;
    } catch {
      return undefined;
    }
  }

  /** Looks again at what can start, e.g. after a limit changed. */
  recheck(): void {
    this.pump();
  }

  /**
   * The watchdog's new look at the queue. When nothing starts, the time of the last pump stays: the watchdog outside the
   * server must still see a queue that does not move.
   */
  retry(): void {
    const pumped = this.pumpedAt;
    const starts = this.startSeq;
    try {
      this.pump();
    } finally {
      if (this.startSeq === starts) this.pumpedAt = pumped;
    }
  }

  /** True while nothing starts on purpose: a drain, a warm-up, a shutdown or an import that is not confirmed. */
  get onPurpose(): boolean {
    return this.paused || this.closed || this.holding || !!this.o.importPaused?.();
  }

  /** When the queue was last pumped to the end (not while it drains or is closed). */
  lastPump(): string | undefined {
    return this.pumpedAt;
  }

  /**
   * `gate` is called before every step, after every run that ends, and once now (for the runs already active).
   * It is synchronous; a reason it returns stops the run before that step.
   */
  setStepGate(gate: () => string | undefined): void {
    this.stepGate = gate;
    this.passGate();
  }

  private passGate(): string | undefined {
    try {
      return this.stepGate?.();
    } catch {
      return "the restart guard failed";
    }
  }

  /** When a job last started, or the scheduler was created. */
  lastStart(): string {
    return this.lastStartAt;
  }

  /** When a job of the story lane (no refinement run, no chore) last started since the process began; undefined: none yet. */
  lastStoryStart(): string | undefined {
    return this.lastStoryStartAt;
  }

  /**
   * A job never inherits the gh identity of the code that called submit(), setPriority(), answer() or pump():
   * it starts in a host scope (a repository's watcher may be the caller).
   */
  private start(q: QueuedJob, account?: string, group = "") {
    withGhEnv(undefined, () => this.startJob(q, account, group));
  }

  private startJob(q: QueuedJob, account: string | undefined, group: string) {
    this.lastStartAt = new Date().toISOString();
    if (!ownLane(q.source)) {
      this.lastStoryStartAt = this.lastStartAt;
      this.saveStoryStart(this.lastStartAt);
    }
    const a: Active = {
      queued: q,
      controller: new AbortController(),
      lines: [],
      listeners: this.pendingListeners.get(q.runId) ?? new Set(),
      done: Promise.resolve(undefined),
      ...(account ? { account } : {}),
      group,
    };
    this.pendingListeners.delete(q.runId);
    this.active.set(q.runId, a);
    for (const fn of [...this.startListeners]) {
      try {
        fn(q.runId);
      } catch {
        // a listener never breaks the queue
      }
    }
    const emit = (e: RunEvent) => a.listeners.forEach((l) => l(e));
    const common = {
      runsDir: this.o.runsDir,
      claudeBin: this.o.claudeBin,
      codexBin: this.o.codexBin,
      pathPrefix: this.o.pathPrefix,
      signal: a.controller.signal,
      config: this.o.config(),
      deliverySettings: () => this.o.config().delivery,
      // evals only, from the Scheduler option: never from a job or its meta, and also on resume (#665)
      ...(this.o.localTest ? { evalRun: true } : {}),
      log: (raw: string) => {
        const line = redactText(raw);
        a.lines.push(line);
        if (a.lines.length > MAX_LOG_LINES) a.lines.shift();
        emit({ type: "log", line });
      },
      onUpdate: (summary: RunSummary) => {
        a.summary = structuredClone(summary);
        noteRunWritten(summary.runDir, summary, { stat: false });
        emit({ type: "update", summary: a.summary });
      },
      // a job without an account falls to the first admin inside runFlow: it stays under the global budget only
      projectDailyBudget: this.o.projectDailyBudget || this.o.userLimits ? (p: ProjectRef, o?: string) => this.projectDailyBudget(p, o) : undefined,
      userDailyBudget: this.o.userLimits && account ? (o: string) => this.userDailyBudget(o) : undefined,
      // evidence only: who asked, when it was queued, and who cancelled it
      actor: actorOf(q.source, queuerOf(q)),
      queuedAt: q.enqueuedAt,
      cancelledBy: () => a.cancelledBy,
      // a stop request (an overrule) ends the run before this step, never once a merge started
      savePause: (intent: RestartPauseIntent) => this.savePause(a, intent),
      dropPause: () => this.dropPause(a),
      stopBefore: (stepId: string) => {
        const first = a.step === undefined;
        a.step = stepId;
        const refused = this.passGate();
        if (refused) return refused;
        const why = this.stopRequests.get(q.runId);
        this.stopRequests.delete(q.runId);
        if (stepIs(stepId, MERGE_GUARD) || (a.summary && mergeStarted(a.summary, 0))) {
          a.merging = true;
        } else if (why) return why;
        return this.pauseAt(a, stepId, first);
      },
    };
    const j = q.job;
    const promise =
      j.kind === "run"
        ? runFlow(j.flow, {
            ...common,
            runId: q.runId,
            task: j.task,
            repo: j.repo,
            vars: j.vars,
            frozenVars: j.frozenVars,
            ...(j.files ? { files: j.files } : {}),
            ...(j.envRestarts ? { envRestarts: j.envRestarts } : {}),
            ...(j.references ? { references: j.references } : {}),
            ...(j.connectors ? { connectors: j.connectors } : {}),
            workspace: queuedWorkspace(q),
            source: q.source,
            owner: q.owner,
            ...(q.autonomy !== undefined ? { queuedAutonomy: q.autonomy } : {}),
            ...(this.o.localTest ? { localTest: true } : { flowId: q.flowId ?? flowFileId(j.flow, j.repo) }),
          })
        : resumeRun({ ...common, runId: j.runId, from: j.from, decision: j.decision, ...(j.envRestart ? { envRestart: true } : {}), ...(j.dependencyRetry ? { dependencyRetry: true } : {}), ...(j.pause ? { pause: j.pause } : {}), ...healerOption(j.healer, q.source) });
    let ended: RunSummary | undefined;
    a.done = promise
      .then((summary) => {
        ended = summary;
        this.o.onFinished?.(summary, q);
        return summary;
      })
      .catch((e: Error) => {
        common.log(`✘ could not start: ${e.message}`);
        return loadRun(this.o.runsDir, q.runId);
      })
      .finally(() => {
        this.stopRequests.delete(q.runId);
        this.active.delete(q.runId);
        this.passGate();
        // saved before `done` resolves, so a restart that waits for this run cannot exit without it
        if (a.requeue && ended?.status === "cancelled" && ended.reason === RESTART_INTERRUPTED) this.requeueInterrupted(q, common.log);
        // a saved resume goes only when the run ended with an outcome: a failed engine promise may have left its state unwritten
        else if (a.savedAhead && ended && ended.status !== "running") this.dropSavedAhead(a);
        if (ended?.status === "stopped") this.resumeAfterArea(q, ended, common.log);
        this.recent.set(q.runId, a);
        setTimeout(() => this.recent.delete(q.runId), 10 * 60_000).unref();
        try {
          this.pump();
        } catch (e) {
          // a pump that fails (for example a queue file that cannot be written) is logged, never lost; the next event pumps again
          (this.o.onProblem ?? ((l) => console.error(l)))(`✘ the queue could not look for the next job: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
    // After the cleanup above: the run is no longer active, so it can be archived. Neither a throwing hook nor a rejected `done` breaks anything.
    void a.done
      .then((s) => {
        if (!s) return;
        try {
          this.o.onSettled?.(s, q);
        } catch {
          // a hook never breaks the queue
        }
      })
      .catch(() => {});
  }
}
