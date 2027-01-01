import { readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isRefinementRun } from "../auth/run-owner.js";
import type { DiskInput } from "../disk.js";
import type { MonitorConfig, WatcherConfig } from "../config.js";
import { pidAlive, readRunForLock, type LockRun, type RunBrief, type RunSummary } from "../engine/state.js";
import { errorLine, GITHUB_LIMIT_RE } from "../errors.js";
import { notAFixOf } from "../failure.js";
import { buildHistory, type DurationHistory } from "../estimate.js";
import type { RateReading } from "../github.js";
import { parseInterval, type TrackedIssue, type WatcherStatus } from "../queue/watcher.js";
import type { Scheduler } from "../queue/scheduler.js";
import { markAutoDemotions, runAutoDemotions } from "../governance/auto-demote.js";
import { appendLiveLog } from "../engine/state.js";
import { markerPathIn } from "../engine/running.js";
import { AreaLockScanner, lockReadComplete, lockScanRoots, lockWorkspaceOf, MAX_LOCKS, type LockFile, type LockRoot } from "./lock-scan.js";
import { detectAll, repairBlind } from "./blind.js";
import { mergeKeepingUnknown, redReader, redStoryRuns, type RedUnsure } from "./branch-red.js";
import { checkIncidents, type IncidentSources } from "./incident-check.js";
import { checkPostmortems } from "./postmortem-check.js";
import { clearedFingerprints, ownerRepo, unjudgedFingerprints, type ActiveRun, type AreaLock, type DetectorLike, type DetectorInput, type LogLine, type WaitingUnlisted } from "./detectors.js";
import { DEFAULT_WORKSPACE } from "../workspaces/list.js";
import { loadUpdateState, type UpdateState } from "../self-update-state.js";
import { loadMemoryRecord, markMemoryHanded, type MemoryRecord } from "../memory-watch.js";
import { loadSelfTests, type SelfTests } from "../self-tests.js";
import { fixCommitsOf, recoverEarlierCommits, withChanged } from "./attempts.js";
import { type Seen, decideBreaker, failedFixes, forgetSkip, isStoryRun, keepEarlier, storyKeys,withoutStoryRuns, type FixFailure } from "./breaker.js";
import { checkFixes, fixRunsOf, type FixEvent } from "./fix.js";
import { deliverFixFailures, outboxFile, queueFixFailures } from "./fix-outbox.js";
import { FixRunReads } from "./fix-reads.js";
import { findingsFile, loadFindings, readFindings, type Finding, saveFindings } from "./findings.js";
import { describeEntry, inQuietTime, loadGuard, openBreaker, storiesState, writeLog, type Loaded } from "./guard.js";
import { activeMutes, expireMutes, muteFor } from "./mutes.js";
import { repairsSince } from "./repair-log.js";
import { openRepairSubjects, pruneRepairSubjects, reconcileRepairs, readRepairSubjects, REPAIR_FAILED, repairedSubjects, repairStateFile } from "./repair-state.js";
import { CALL_BUDGET, type Reporter, type StoryNowResult } from "./report.js";
import { MAX_INVESTIGATIONS_PER_CHECK } from "./investigate.js";
import { withStory } from "./state.js";
import { errorBudgetResolved, keptSeverity } from "./slo-detectors.js";
import { BaseStopReader } from "./red-stops.js";
import { SloInputCache, sloLookbackHours } from "./slo-input.js";
import { markerHash } from "./story.js";
import { adoptUpdateStories } from "./update-story.js";
import { ALL_DETECTORS, isAskDetector } from "./work-detectors.js";
import { ALL_FOLDERS, developTurnOf } from "./develop-turn.js";
import { chainLists } from "./chains.js";
import { newestSlotWait } from "../steps/slot-waits.js";
import { collectTestTimes, readTestTimesFile, type TestTimeSample } from "./test-times.js";
import { unlistedCandidates, UnlistedTracker, type RunState } from "./unlisted.js";

export interface MonitorDeps {
  scheduler: Pick<Scheduler, "briefs" | "get" | "queue"> & Partial<Pick<Scheduler, "getStrict" | "briefsAsync" | "lastStart" | "lastStoryStart" | "unreadableRunSince">>;
  /** The other watchers with their status. */
  watchers: () => { cfg: WatcherConfig; status: WatcherStatus; issues?: TrackedIssue[] }[];
  /** Set while the server waits to restart. */
  restart?: () => DetectorInput["restart"];
  thresholds: () => MonitorConfig;
  /** Whether new serious findings lower the autonomy level of the component they name (`governance.auto_demote`, #647). Not set: no. */
  autoDemote?: () => boolean;
  serverLog?: () => LogLine[];
  rateLimit?: () => RateReading | undefined;
  /** Runs before the detectors of every check (the manager reads the request limit here). */
  beforeCheck?: () => Promise<void>;
  log: (msg: string) => void;
  /** The issues Needs you lists now (dismissed ones too). Undefined or a throw: not known, so the waiting-unlisted detector stays quiet. */
  needsYou?: () => readonly { repo: string; issue: number }[] | undefined;
  /** Writes bug stories for findings that last (only when `report_to` is set). */
  reporter?: Pick<Reporter, "report"> & Partial<Pick<Reporter, "storyNow">>;
  /** Investigates new product faults (#1803), once per normal check, not for "make a story now". A throw does not fail the check. */
  /** `left`: the GitHub calls of this check that are not spent yet (the monitor's CALL_BUDGET, less what it spent). */
  /** `investigations`: what is left of MAX_INVESTIGATIONS_PER_CHECK after the Reporter's investigations of this check (#1842). */
  productFaults?: (now: Date, left: number, investigations: number) => Promise<void>;
  /** GitHub CI workflows that are red on main (see ci-watch.ts). */
  ciWatch?: () => DetectorInput["ciWatch"];
  /** Sources of the incident record (incident-check.ts) that only the server knows. */
  incidents?: IncidentSources;
  /** Open bot pull requests to ask about, and the fingerprints that are known to be over (see bot-prs.ts). */
  botPrs?: () => DetectorInput["botPrs"];
  botPrsResolved?: () => string[];
  /** The newest error-budget answers of the watched repositories (#1274). */
  errorBudgets?: () => DetectorInput["errorBudgets"] | Promise<DetectorInput["errorBudgets"]>;
  /** The repositories whose budget is watched, in lower case; without it, those of the enabled issue watchers of `watchers`. */
  budgetRepos?: () => ReadonlySet<string>;
  /** The runs folder: where the owner of a lock is read from, by run id (raw stored record). Without it the scheduler is asked (tests). */
  runsDir?: string;
  /** The watch after deploys (#1793): called once per check; answers the open rollback proposals, undefined when not known. `signal` fires when the monitor stops. */
  deployWatch?: (now: Date, signal: AbortSignal) => Promise<DetectorInput["rollbacks"]>;
  /** For tests. */
  file?: string;
  detectors?: DetectorLike[];
  now?: () => Date;
  selfUpdate?: () => { state: UpdateState; broken: boolean };
  /** The saved memory growth, and marking it as taken over by the bug stories. */
  memory?: () => MemoryRecord | undefined;
  memoryHanded?: (at: string, now: Date) => void;
  /** The free space of the data folder's disk; with sizes while it is under `percent` (see diskWatch in disk.ts). Without it, no disk is judged. */
  disk?: (percent: number) => Promise<DiskInput | undefined>;
  /** The times of the Foundry's own test runs and its load-sensitive tests (default: read from the data folder). */
  selfTests?: () => SelfTests;
  /** The guard rails: without it there is no circuit breaker and no counting of failed fixes. `beforeOpen` is for tests. */
  guard?: { startedAt?: Date; onLogError?: (msg: string) => void; beforeOpen?: () => void };
  /** The running Foundry's own build: its GitHub repository and whether it contains a commit. Without it, the fix commit is not known. */
  self?: { repo: string; contains: (commit: string) => boolean; changed?: (commit: string) => Promise<string[] | undefined> };
}

/** What "make a story now" answers: the reporter's answer, or that the finding is unknown or the check failed. */
export type MonitorStoryResult = StoryNowResult | { ok: false; code: "unknown" | "failed" };

/** At most this many runs are loaded in one check. */
export const MAX_RUNS = 1000;
const YIELD_EVERY = 25;
/** Most fix commits whose changed files are read in one check (#1360). */
const CHANGED_READS = 5;
/** Most story runs loaded in one check to recover the lost fix commits of earlier stories (#1616). */
const EARLIER_COMMIT_READS = 10;
/** Failed reads of one fix commit's changed files before it is given up (per process). */
const CHANGED_TRIES = 4;
const HOUR = 3_600_000;
/** The repair log is read this far back for the repairs the state could not count (see repair-state.ts). */
const REPAIR_WINDOW_MS = 30 * 24 * HOUR;
/** How many succeeded runs make the usual step times (as many as the estimates read). */
export const USUAL_RUNS = 500;
/** How long the run record of a lock's owner may take to read. */
const OWNER_READ_MS = 2_000;

/** Whether a marker file is there. A missing one is no marker; any other failure is thrown, and the caller keeps the holder. */
const markerPresent = (path: string): Promise<boolean> =>
  stat(path).then(() => true, (e: unknown) => {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  });

/** The newest time anything was written to the logs of a run (live.log, the step logs and the wait files of test-slot). Undefined when there is none. */
export function lastLogWrite(runDir: string): string | undefined {
  let newest = 0;
  const look = (file: string) => {
    try {
      newest = Math.max(newest, statSync(file).mtimeMs);
    } catch {
      // a missing log is no write
    }
  };
  look(join(runDir, "live.log"));
  try {
    for (const f of readdirSync(join(runDir, "logs"))) look(join(runDir, "logs", f));
  } catch {
    // no logs folder yet
  }
  // a step that waits for a test slot is alive: test-slot touches its wait file at least every 5 s
  newest = Math.max(newest, newestSlotWait(runDir));
  return newest ? new Date(Math.round(newest)).toISOString() : undefined;
}

/**
 * The ended runs whose tests were checked for processes left behind, with their GitHub repository. Made from the run list, so
 * no run is loaded and no look-back applies. A cancelled or unfinished run says nothing.
 */
export function testRunsOf(briefs: RunBrief[]): NonNullable<DetectorInput["testRuns"]> {
  return briefs.flatMap((b) => {
    if (!b.testLeftovers || isRefinementRun(b.source) || !["succeeded", "failed", "stopped"].includes(b.status)) return [];
    const repo = ownerRepo({ vars: { github_repo: b.githubRepo } } as unknown as RunSummary);
    return repo ? [{ repo, ...(b.flow ? { flow: b.flow } : {}), ...b.testLeftovers }] : [];
  });
}

/**
 * True when the bug stories took over the growth seen at `at`: a story is owed, a person decides, or a story covers it. A
 * closed story does not cover a growth from after its fix started to run: that one waits until a new story is owed.
 */
export function memoryTakenOver(f: Pick<Finding, "due" | "needsYou" | "report">, at: string): boolean {
  if (f.due || f.needsYou) return true;
  const m = f.report;
  if (!m) return false;
  if (!m.closedAt || m.muted || !m.clockAt) return true;
  return Date.parse(at) <= Date.parse(m.clockAt) || Date.parse(m.at) >= Date.parse(at);
}

export { areaLockDir, readAreaLocks, readAllAreaLocks, type LockFile } from "./lock-scan.js";

/** The newest log lines. Lines that match `keep` have their own short list, so a busy log cannot push them out. */
export function logRing(max = 2000, keep: RegExp = GITHUB_LIMIT_RE, maxKept = 100): { push(text: string): void; lines(): LogLine[] } {
  type Entry = LogLine & { seq: number };
  const recent: Entry[] = [];
  const kept: Entry[] = [];
  let seq = 0;
  const trim = (list: Entry[], n: number) => list.length > n * 2 && list.splice(0, list.length - n);
  return {
    push(text) {
      const e = { seq: seq++, at: new Date().toISOString(), text };
      recent.push(e);
      trim(recent, max);
      if (keep.test(text)) {
        kept.push(e);
        trim(kept, maxKept);
      }
    },
    lines() {
      const all = new Map<number, Entry>();
      for (const e of recent.slice(-max)) all.set(e.seq, e);
      for (const e of kept.slice(-maxKept)) all.set(e.seq, e);
      return [...all.values()].sort((a, b) => a.seq - b.seq).map(({ at, text }) => ({ at, text }));
    },
  };
}

/**
 * Checks the Foundry itself on a schedule and records what is wrong in its findings file. With `report_to` set, a
 * finding that lasts becomes one bug story in that repository (see report.ts); without it, nothing leaves the machine.
 */
export class Monitor {
  status: WatcherStatus;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private inFlight?: Promise<void>;
  /** Aborted by `stop()`: the watch after deploys sends nothing more and cancels its requests. */
  private cancel = new AbortController();
  private prevEnd?: number;
  private prevStart?: number;
  private manual = false;
  /** Failed story runs already read: whether they were no real try at a fix, by the time they were last written. */
  private notFixRuns = new Map<string, { updatedAt: string; notFix: boolean }>();
  /** Failed story runs that could not be read and were logged once. */
  private unreadFixRuns = new Set<string>();
  /** Area lock key → when the monitor first saw it without a running owner. */
  private orphans = new Map<string, string>();
  /** Repositories whose locks the server freed since the last saved check, with the number of the latest notice for each. */
  private freed = new Map<string, number>();
  /** The merge turn of develop could not be judged at the last check (logged once per stretch). */
  private developUnsure = false;
  /** The one bounded read of the lock folders; a read that does not settle keeps it busy (see lock-scan.ts). */
  private readonly lockScanner = new AreaLockScanner();
  /** The trusted-storage or marker read that has not settled yet (one at a time, see guarded). */
  private ioPending?: Promise<void>;
  private freedNotices = 0;

  /** The server freed locks of these repositories: their `orphan-lock` findings are closed at the next check that reads the locks afterwards. */
  locksFreed(repos: string[]): void {
    for (const r of repos) this.freed.set(r, ++this.freedNotices);
  }
  private unlisted = new UnlistedTracker();
  /** When the server last woke up from a sleep (as far as the monitor saw). */
  private wokeAt?: string;
  private slo = new SloInputCache();
  private usualCache?: { at: number; hours: number; history: DurationHistory };
  private testTimesCache?: { at: number; target: string; samples: TestTimeSample[] };
  /** The notes of the last check: one is logged when it first appears. */
  private noted = new Set<string>();
  /** The problems of the last automatic demotions: one is logged when it first appears. */
  private demoteNoted = new Set<string>();
  /** An admin's wish for one story: the next check makes it (and does no other reporting). Kept in memory only. */
  private wish?: { hash: string; by: string; result?: MonitorStoryResult };
  /** "Make a story now" calls run one after the other. */
  private wishes: Promise<unknown> = Promise.resolve();

  constructor(public cfg: WatcherConfig, private d: MonitorDeps) {
    this.status = { id: cfg.id, lastActions: [] };
  }

  private readonly stopReader = new BaseStopReader();
  private readonly readReds = redReader((m) => this.d.log(`[${this.cfg.id}] ${m}`));

  /** The story runs read for their fix commit: which have none, and which could not be read. */
  private readonly reads = new FixRunReads((m) => this.d.log(`[${this.cfg.id}] ${m}`));

  private now() {
    return this.d.now?.() ?? new Date();
  }

  start() {
    this.stopped = false;
    if (this.cancel.signal.aborted) this.cancel = new AbortController();
    this.status.startedAt = new Date().toISOString();
    const loop = async () => {
      await this.tick();
      if (this.stopped) return;
      let every: number;
      try {
        every = parseInterval(this.cfg.every);
      } catch {
        return; // tick() reported the invalid interval as the monitor's error
      }
      this.status.nextTick = new Date(Date.now() + every).toISOString();
      this.timer = setTimeout(loop, every);
      this.timer.unref?.();
    };
    void loop();
  }

  stop() {
    this.stopped = true;
    // the watch after deploys stops dispatching and cancels its requests (#1793)
    this.cancel.abort();
    clearTimeout(this.timer);
    this.status.nextTick = undefined;
  }

  /** The check in flight, if any (it never rejects). */
  busy(): Promise<void> | undefined {
    return this.inFlight;
  }

  /** Writes a line to the server log and to the card's recent activity. */
  act(msg: string) {
    this.d.log(`[${this.cfg.id}] ${msg}`);
    this.status.lastActions = [`${new Date().toLocaleTimeString()} ${msg}`, ...this.status.lastActions].slice(0, 20);
  }

  /** One check. Never throws; a check in flight is shared. A manual check never counts as "after a sleep". */
  tick(manual = false): Promise<void> {
    if (manual) this.manual = true;
    return (this.inFlight ??= this.check().finally(() => (this.inFlight = undefined)));
  }

  private async check(): Promise<void> {
    try {
      this.prevStart = await this.run();
      this.status.lastError = undefined;
      this.status.errorSince = undefined;
      this.status.errorCount = undefined;
      this.status.lastOk = new Date().toISOString();
    } catch (e) {
      this.status.lastError = errorLine((e as Error).message);
      this.status.errorSince ??= new Date().toISOString();
      this.status.errorCount = (this.status.errorCount ?? 0) + 1;
      this.prevStart = undefined; // the time of a check that did not finish was not observed
      this.d.log(`[${this.cfg.id}] ! ${this.status.lastError}`);
    } finally {
      this.status.lastTick = new Date().toISOString();
      this.prevEnd = this.now().getTime();
      this.manual = false;
    }
  }

  /** Runs one check and returns its start (ms), which counts as observed only because the check finished. */
  private async run(): Promise<number> {
    const start = this.now();
    const every = parseInterval(this.cfg.every);
    const gap = this.prevEnd !== undefined && start.getTime() - this.prevEnd > every + 60_000;
    const asleep = !this.manual && gap;
    // Normal work: the time since the last check began, unless the monitor did not look in between (a manual check is judged by the gap too).
    const worked = this.prevStart !== undefined && !gap ? Math.max(0, start.getTime() - this.prevStart) : 0;
    // Kept for the later checks too: the detectors that skip the check after a sleep must not judge old times right after it.
    if (asleep) this.wokeAt = start.toISOString();
    const config = this.d.thresholds();
    await this.d.beforeCheck?.().catch(() => {}); // e.g. read GitHub's request limit, so the detectors see it
    const briefs = this.d.scheduler.briefsAsync ? await this.d.scheduler.briefsAsync() : this.d.scheduler.briefs();
    const file = this.d.file ?? findingsFile();
    const stored = loadFindings(file);
    if (stored.broken) this.act("the findings file could not be read; it was kept as monitor-findings.json.broken");
    // Runs that build a bug story of the monitor are never looked at: a story about its own repair would run in circles.
    const stories = storyKeys(stored.findings);
    const storyRuns = briefs.filter((b) => isStoryRun(b, stories));
    const notFix = await this.notFixes(storyRuns);
    const allRuns = await this.collect(briefs, start, config);
    const queue = this.d.scheduler.queue();
    const allActive: ActiveRun[] = queue.active.flatMap((a) => {
      try {
        const run = this.d.scheduler.get(a.runId);
        return run ? [{ run, lastWrite: lastLogWrite(run.runDir) }] : [];
      } catch {
        return []; // a run.json that cannot be read is left out
      }
    });
    const history = await this.usual(briefs, start, config);
    const testTimes = await this.testTimes(briefs, stories, start, config);
    const activeIds = queue.active.map((a) => a.runId);
    // Taken just before the locks are read: a lock freed before this point is not in the list the detectors see.
    const freedNow = new Map(this.freed);
    // One bounded, asynchronous read of all lock folders: a stalled file system cannot hold the check (see lock-scan.ts).
    const scan = await this.lockScanner.scan(lockScanRoots);
    const allLocks = scan.locks;
    // The owners (trusted storage by run id, never a lock's runDir) and the markers are read here, without blocking (see guarded).
    const owners = await this.storedRuns([...new Set(allLocks.map((l) => l.runId))]);
    const markers = await this.markersOf(allLocks, scan.roots);
    const turn = developTurnOf({
      locks: allLocks, max: MAX_LOCKS, gaps: scan.gaps, loaded: allActive, activeIds,
      loadRun: (id) => {
        const s = owners.get(id) ?? { unreadable: true as const };
        if ("unreadable" in s) throw new Error("the run cannot be read"); // developTurnOf counts it as an anonymous holder
        return "run" in s ? s.run : undefined;
      },
      lastWriteOf: (run) => lastLogWrite(run.runDir),
      isMarked: (id, ws) => markers.get(`${ws}|${id}`) ?? true,
    });
    const unsureNow = turn.unsure.some((k) => k === ALL_FOLDERS || k.endsWith("/*"));
    if (unsureNow && !this.developUnsure) this.d.log(`[${this.cfg.id}] some lock folders of the merge turn of develop could not be read; nothing is closed for them`);
    this.developUnsure = unsureNow;
    const seen = withoutStoryRuns(
      { runs: allRuns, active: allActive, watchers: this.d.watchers(), locks: allLocks },
      stories,
      storyRuns.flatMap((b) => [b.runId, b.dirName]),
    );
    const sloIn = await this.slo.build(seen.runs, new Map(briefs.map((b) => [b.runDir, b.updatedAt])), start, config);
    const memory = (this.d.memory ?? loadMemoryRecord)();
    const disk = await this.d.disk?.(config.disk_low.percent).catch(() => undefined);
    const update = (this.d.selfUpdate ?? loadUpdateState)();
    // The occurrences the repair state could not take are counted now, from the log; then the state is read.
    reconcileRepairs(repairStateFile(), repairsSince(start.getTime() - REPAIR_WINDOW_MS));
    // A queued story job is not looked at either; the active jobs stay, they fill the slots.
    const noStories = (q: typeof queue) => ({ ...q, pending: q.pending.filter((p) => !isStoryRun({ githubRepo: p.githubRepo, issue: p.issue }, stories)) });
    const queueNow = () => noStories(this.d.scheduler.queue());
    const baseReds = this.readReds("red base branch state", this.d.incidents?.baseReds);
    const ciReds = this.readReds("GitHub CI state", this.d.incidents?.ciReds);
    const fixRuns = redStoryRuns({ baseReds, ciReds }, briefs, queue, (dir) => this.d.scheduler.get(dir), (since) => this.d.scheduler.unreadableRunSince?.(since) === true);
    const baseStops = await this.stopReader.read(seen.runs);
    if (this.stopReader.skipped) this.d.log(`[${this.cfg.id}] ${this.stopReader.skipped} baseline stop record(s) left out of this check (a read was stuck or the check ran out of time)`);
    const input: DetectorInput = {
      now: start, asleep, config, runs: seen.runs, baseStops, watchers: seen.watchers, log: this.d.serverLog?.() ?? [], rate: this.d.rateLimit?.(),
      queue: noStories(queue), liveQueue: queue, holders: { runs: allRuns, active: allActive }, monitorId: this.cfg.id,
      ...(this.wokeAt ? { wokeAt: this.wokeAt } : {}),
      unreadableRunSince: (since) => this.d.scheduler.unreadableRunSince?.(since) === true,
      active: seen.active, developLocks: turn.locks, developUnsure: turn.unsure, developExternal: turn.external, developAnonymous: turn.anonymous, areaLocks: this.areaLocks(start, activeIds, seen.locks, owners, lockReadComplete(allLocks, scan.gaps)), areaLocksUnsure: !lockReadComplete(allLocks, scan.gaps), unlisted: this.waitingUnlisted(start, briefs, seen.watchers, stories), issueLists: this.issueLists(briefs, seen.watchers, stories), lastStart: this.d.scheduler.lastStart?.(), storyStart: this.d.scheduler.lastStoryStart?.(), restart: this.d.restart?.(), history,
      update, memory, disk, repairs: readRepairSubjects(), measures: sloIn.measures, evidence: sloIn.evidence, testTimes, selfTests: (this.d.selfTests ?? loadSelfTests)(),
      testRuns: testRunsOf(briefs.filter((b) => !isStoryRun(b, stories))),
      ciWatch: this.d.ciWatch?.(),
      baseReds, ciReds, fixRuns,
      botPrs: this.d.botPrs?.(),
      errorBudgets: await Promise.resolve(this.d.errorBudgets?.()).catch(() => undefined), // no answer: nothing is judged, and nothing is closed
      rollbacks: await Promise.resolve(this.d.deployWatch?.(start, this.cancel.signal)).catch(() => undefined), // same: not known
    };
    // The monitor checks itself (blind.ts): a measure that stands still while no detector speaks is a finding of its own.
    const detectors = this.d.detectors ?? ALL_DETECTORS;
    const blindOpts = { everyMs: every, startedAt: this.status.startedAt, logKnown: !!this.d.serverLog };
    let judged = input; // the inputs the findings come from: what is over is judged from the same ones
    const found = repairBlind(detectAll(detectors, input, blindOpts), {
      detectors, input, blind: blindOpts, now: start, used: (i) => { judged = i; },
      again: () => ({ ...input, now: this.now(), queue: queueNow(), liveQueue: this.d.scheduler.queue(), lastStart: this.d.scheduler.lastStart?.(), storyStart: this.d.scheduler.lastStoryStart?.(), restart: this.d.restart?.() }),
      log: (l) => this.d.log(`[${this.cfg.id}] ${l}`),
    });
    // Read again: the repair above may have written lines that end or start a repair-failed finding.
    const repairs = readRepairSubjects();
    const resolved = new Set([
      ...[...freedNow.keys()].map((r) => `orphan-lock|area|${r}`),
      ...repairedSubjects(repairs).map((s) => `${REPAIR_FAILED}|${s}`),
      ...(this.d.botPrsResolved?.() ?? []),
      ...errorBudgetResolved(stored.findings, input.errorBudgets, this.d.budgetRepos?.() ?? new Set(seen.watchers.filter((w) => w.cfg.enabled && w.cfg.source === "issues").map((w) => w.cfg.github_repo.toLowerCase())), start),
      ...clearedFingerprints(detectors, stored.findings, found, judged),
    ]);
    const unjudged = new Set(unjudgedFingerprints(detectors, stored.findings, found, judged));
    const unsure = this.d.incidents?.redUnsure;
    const reds = { baseReds: input.baseReds, ciReds: input.ciReds, fixRuns: input.fixRuns, ...(unsure ? { unsure: (...a: Parameters<RedUnsure>) => unsure(...a, start) } : {}) };
    const merged = mergeKeepingUnknown(stored.findings, keptSeverity(found, stored.findings, input.errorBudgets), reds, start, resolved, unjudged);
    let findings = merged.findings;
    // Only findings that appear now can lower a level; a broken file makes every finding look new, so nothing is marked then.
    const autoDemote = this.autoDemoteOn();
    if (!stored.broken && autoDemote) markAutoDemotions(merged.fresh, start);
    const guard = this.d.guard;
    let failed: FixFailure[] = [];
    let fixEvents: FixEvent[] = [];
    let loaded: Loaded | undefined;
    if (guard) {
      if (inQuietTime(start, guard.startedAt, config.cooldown_minutes)) for (const f of merged.fresh) f.quietStart = true;
      ({ findings, failed } = failedFixes(findings, storyRuns, notFix));
      if (config.report_to) {
        const target = config.report_to;
        const contains = this.d.self && this.d.self.repo.toLowerCase() === target.toLowerCase() ? this.d.self.contains : undefined;
        const looked = contains ? await this.fixCommits(findings, storyRuns, target, start, config.fix_wait_days) : { findings, pending: new Set<string>() };
        ({ findings, events: fixEvents } = checkFixes(looked.findings, { target, now: start, startedAt: guard.startedAt, waitDays: config.fix_wait_days, worked, contains, pending: looked.pending, unknown: new Set([...merged.unknown, ...unjudged]) }));
      }
      for (const m of expireMutes(start, { now: start, onLogError: guard.onLogError })) this.act(describeEntry({ event: "mute-ended", reason: "expired", detector: m.detector }));
      loaded = loadGuard();
      // The breaker is closed again: stories that were skipped because of it are written to the log again if it reopens.
      if (loaded.ok && !loaded.data.breaker?.open) findings = forgetSkip(findings, "breaker");
    }
    // A story the self-update filed is known from here on. Last: the marks above are set on the merged objects themselves.
    if (config.report_to) findings = adoptUpdateStories(findings, update.state, config.report_to);
    // Before the counts: a stop in between counts the same runs again, as the same events (#1641).
    const outbox = outboxFile(file);
    queueFixFailures(failed, outbox);
    saveFindings(findings, file);
    // A success is needed until its repair-failed finding is gone (the check above saw it); then it is dropped.
    pruneRepairSubjects(repairStateFile(), openRepairSubjects(findings));
    // Acknowledged only once saved (a failed check keeps them). A notice that came in during the check has a newer number and stays.
    for (const [r, n] of freedNow) if (this.freed.get(r) === n) this.freed.delete(r);
    // A stop before here delivers the queued "fix failed" events at the next check.
    for (const a of deliverFixFailures({ file: outbox, now: start, ask: isAskDetector, onLogError: guard?.onLogError })) this.act(a);
    this.applyAutoDemotions(findings, allActive, file, autoDemote);
    const githubCalls = await checkIncidents({
      now: start, briefs, load: (dir) => this.d.scheduler.get(dir), update, findings, sources: this.d.incidents ?? {},
      log: (l) => this.d.log(`[${this.cfg.id}] ${l}`), act: (m) => this.act(m),
    });
    for (const x of fixEvents) {
      const entry = { event: x.event, detector: x.finding.detector, fingerprint: x.finding.fingerprint, repo: x.finding.report?.repo, issue: x.issue, ...(x.reason ? { reason: x.reason } : {}), ...(x.count !== undefined ? { count: x.count } : {}) };
      writeLog(entry, { now: start, onError: guard?.onLogError });
      this.act(describeEntry(entry));
    }
    for (const f of merged.fresh) this.act(`new finding (${f.severity}) ${f.detector}: ${f.summary}`);
    for (const f of merged.gone) this.act(`finding gone: ${f.detector}: ${f.summary}`);
    if (merged.dropped) this.act(`${merged.dropped} findings were dropped to keep the list at its limit`);
    if (guard && loaded?.ok && config.report_to) {
      const state = storiesState(loaded, { startedAt: guard.startedAt, cooldownMinutes: config.cooldown_minutes, now: start });
      if (state.state === "on" || state.state === "quiet") {
        const from = loaded.data.breaker?.from;
        // Muted findings, and the runs of their stories, do not count.
        const decide = (l: Loaded) => {
          const mutes = activeMutes(l, start);
          if (!mutes.length) return decideBreaker({ findings, storyRuns, config: config.breaker, now: start, from, notFix });
          const muted = findings.filter((f) => muteFor(mutes, f));
          const keys = storyKeys(muted);
          return decideBreaker({ findings: findings.filter((f) => !muted.includes(f)), storyRuns: storyRuns.filter((b) => !isStoryRun(b, keys)), config: config.breaker, now: start, from, notFix });
        };
        const why = decide(loaded);
        if (why) {
          guard.beforeOpen?.();
          const open = openBreaker(why, from, { now: start, onLogError: guard.onLogError, recheck: (data) => decide({ ok: true, data }) });
          if (open && open.since === start.toISOString()) this.act(describeEntry({ event: "breaker-open", reason: open.reason, count: open.count, minutes: "minutes" in open ? open.minutes : undefined }));
        }
      }
    }
    let filed = 0;
    // The calls to GitHub this check has spent so far; the product fault stories get what is left of the same budget (#1804).
    let reportCalls = githubCalls;
    let investigated = 0;
    const wish = this.wish;
    this.wish = undefined;
    if (wish && this.d.reporter?.storyNow) {
      // A wished check makes that one story and nothing else: no "seen again", no other story, no comment, no notes.
      wish.result = await this.makeWished(findings, wish, start, file);
      if (wish.result.ok && wish.result.made) filed = 1;
    } else if (this.d.reporter) {
      const r = await this.d.reporter.report(findings, start, (f) => saveFindings(keepEarlier(findings, f), file), githubCalls);
      for (const a of r.actions) this.act(a);
      for (const n of r.notes) if (!this.noted.has(n)) this.d.log(`[${this.cfg.id}] ${n}`);
      this.noted = new Set(r.notes);
      this.status.notes = r.notes.length ? r.notes : undefined;
      filed = r.made ?? 0;
      reportCalls = r.calls ?? reportCalls;
      investigated = r.investigated ?? 0;
    }
    // A wished check makes its one story and nothing else.
    if (!wish) {
      if (this.d.productFaults) {
        try {
          await this.d.productFaults(start, Math.max(0, CALL_BUDGET - reportCalls), Math.max(0, MAX_INVESTIGATIONS_PER_CHECK - investigated));
        } catch (e) {
          this.d.log(`[${this.cfg.id}] product faults: ${e instanceof Error ? e.message.slice(0, 200) : "failed"}`);
        }
      }
      await checkPostmortems({
        now: start, load: (dir) => (this.d.scheduler.getStrict ? this.d.scheduler.getStrict(dir) : this.d.scheduler.get(dir)), findings, target: config.report_to, epic: config.gap_epic, sources: this.d.incidents ?? {},
        log: (l) => this.d.log(`[${this.cfg.id}] ${l}`), act: (m) => this.act(m),
      });
    }
    if (memory && !memory.handed) this.handOverMemory(memory, file, start);
    // One line per check in the server log (not in the card's recent activity), so it can be seen that the monitor ran.
    const bugs = config.report_to ? `${filed} bug stories filed` : "no bug stories (monitor.report_to is not set)";
    this.d.log(`[${this.cfg.id}] check: ${findings.filter((f) => !f.gone).length} findings (${merged.fresh.length} new), ${bugs}`);
    return start.getTime();
  }

  /** Marks the memory growth once the saved findings show that a bug story is owed or covers it. Tried again at the next check. */
  private handOverMemory(memory: MemoryRecord, file: string, now: Date): void {
    try {
      const f = readFindings(file).findings.find((x) => x.fingerprint === "memory-growth");
      if (f && memoryTakenOver(f, memory.at)) (this.d.memoryHanded ?? markMemoryHanded)(memory.at, now);
    } catch {
      // not marked: the growth stays a finding
    }
  }

  private autoDemoteOn(): boolean {
    try {
      return this.d.autoDemote?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * Lowers the components that new serious findings name (see auto-demote.ts). Never throws and never waits for a lock. Off:
   * the pending demotions are dropped, so switching it on again does not lower for findings seen while it was off.
   */
  private applyAutoDemotions(findings: Finding[], active: ActiveRun[], file: string, on: boolean): void {
    try {
      if (!on) {
        let changed = false;
        for (const f of findings) if (f.autoDemote?.left.length) {
          f.autoDemote.left = [];
          changed = true;
        }
        this.demoteNoted = new Set();
        if (changed) saveFindings(findings, file);
        return;
      }
      if (!findings.some((f) => !f.gone && f.autoDemote?.left.length)) {
        this.demoteNoted = new Set();
        return;
      }
      const r = runAutoDemotions(findings, (all) => saveFindings(all, file));
      for (const d of r.demoted) {
        this.act(`auto-demote: ${d.name} ${d.from}→${d.to} (${d.detector})`);
        const name = d.name.toLowerCase();
        for (const { run } of active) {
          if (d.ref.kind === "flows" ? run.flow !== d.name : ownerRepo(run)?.toLowerCase() !== name) continue;
          appendLiveLog(run.runDir, `autonomy: ${d.name} was lowered to ${d.to} by the monitor (${d.detector}); this run keeps its level`);
        }
      }
      for (const p of r.problems) if (!this.demoteNoted.has(p)) this.act(p);
      this.demoteNoted = new Set(r.problems);
      if (r.changed) saveFindings(findings, file);
    } catch {
      // a failed demotion never fails the check; it is tried again at the next check
    }
  }

  /** Makes the story an admin asked for. The finding is saved onto the newest file, so another writer's changes are kept. */
  private async makeWished(findings: Finding[], wish: { hash: string; by: string }, now: Date, file: string): Promise<MonitorStoryResult> {
    const f = findings.find((x) => markerHash(x.fingerprint) === wish.hash);
    if (!f) return { ok: false, code: "unknown" };
    const r = await this.d.reporter!.storyNow!(findings, f.fingerprint, now, wish.by, (changed) => {
      const newest = readFindings(file);
      // Never write over a file that cannot be read now: the story is on GitHub and is taken up later by its marker.
      if (newest.broken) throw new Error("the findings file cannot be read");
      saveFindings(keepEarlier(newest.findings, withStory(newest.findings, changed)), file);
    });
    if (r.ok && r.made) this.act(`bug story #${r.issue} made (${f.detector}): an admin asked for it`);
    return r;
  }

  /**
   * "Make a story now" for the finding with this hash. Waits for a check in flight, then runs a check of its own that makes
   * that one story. Never throws.
   */
  storyNow(hash: string, by: string): Promise<MonitorStoryResult> {
    const run = async (): Promise<MonitorStoryResult> => {
      while (this.inFlight) await this.inFlight;
      const wish: { hash: string; by: string; result?: MonitorStoryResult } = { hash, by };
      this.wish = wish;
      try {
        await this.tick(true);
      } finally {
        if (this.wish === wish) this.wish = undefined;
      }
      return wish.result ?? { ok: false, code: "failed" };
    };
    const next = this.wishes.then(run, run);
    this.wishes = next.catch(() => undefined);
    return next.catch((): MonitorStoryResult => ({ ok: false, code: "failed" }));
  }

  /**
   * The folder names of failed story runs that were no real try at a fix (see `notAFixOf`). One run file is read per failed
   * run and only again when the run changed. A run that cannot be read for now is in the set too (it neither counts nor
   * resets) and is read again at the next check. Yields while it reads.
   */
  private async notFixes(storyRuns: RunBrief[]): Promise<Set<string>> {
    const out = new Set<string>();
    const seen = new Set<string>();
    let loads = 0;
    for (const b of storyRuns) {
      if (b.status !== "failed" || b.interrupted) continue;
      seen.add(b.dirName);
      let hit = this.notFixRuns.get(b.dirName);
      if (!hit || hit.updatedAt !== b.updatedAt) {
        if (loads > 0 && loads % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r));
        loads++;
        let notFix = false;
        try {
          const run = this.d.scheduler.get(b.dirName);
          notFix = !!run && notAFixOf(run) !== undefined;
        } catch (e) {
          if (!this.unreadFixRuns.has(b.dirName)) this.d.log(`[${this.cfg.id}] run ${b.dirName} cannot be read for now: ${e instanceof Error ? e.message : String(e)}; it is counted once it can be read`);
          this.unreadFixRuns.add(b.dirName);
          out.add(b.dirName);
          continue;
        }
        this.unreadFixRuns.delete(b.dirName);
        hit = { updatedAt: b.updatedAt, notFix };
        this.notFixRuns.set(b.dirName, hit);
      }
      if (hit.notFix) out.add(b.dirName);
    }
    for (const k of [...this.notFixRuns.keys()]) if (!seen.has(k)) this.notFixRuns.delete(k);
    for (const k of [...this.unreadFixRuns]) if (!seen.has(k)) this.unreadFixRuns.delete(k);
    return out;
  }

  /**
   * Finds the fix commit of the stories that wait for the update: the newest succeeded run that built the story and printed
   * one. At most one run is read per story and check. A story is `pending` while a run that might hold the commit is left,
   * so a restart does not start its clock too early. A run that could not be read in its first tries no longer holds the
   * clock back, but is read again after a cooldown, after the story's runs that still have tries (see FixRunReads, #1667).
   */
  private async fixCommits(findings: Finding[], storyRuns: RunBrief[], target: string, now: Date, waitDays: number): Promise<{ findings: Finding[]; pending: Set<string> }> {
    const pending = new Set<string>();
    const nowMs = now.getTime();
    let loads = 0;
    const out: Finding[] = [];
    for (const f of findings) {
      const m = f.report;
      out.push(f);
      if (!m || m.repo.toLowerCase() !== target.toLowerCase() || !m.closedAt || m.muted || m.clockAt || m.fixCommit) continue;
      if (now.getTime() - Date.parse(m.closedAt) >= waitDays * 24 * HOUR) continue; // the wait is over: the clock starts anyway
      const left = this.reads.toRead(fixRunsOf(m, storyRuns).map((b) => b.dirName), nowMs);
      const first = left[0];
      if (!first) continue;
      if (loads > 0 && loads % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r));
      loads++;
      const commit = this.loadFixCommit(first, nowMs);
      if (commit) {
        out[out.length - 1] = { ...f, report: { ...m, fixCommit: commit } };
        continue;
      }
      if (left.some((d) => this.reads.undecided(d))) pending.add(f.fingerprint);
    }
    const recovered = await this.earlierCommits(out, storyRuns, target, nowMs);
    return { findings: await this.withChangedFiles(recovered, target, nowMs), pending };
  }

  /** The fix commit a story run printed, if any. FixRunReads keeps what the read gave. */
  private loadFixCommit(dirName: string, nowMs: number): string | undefined {
    return this.reads.load(dirName, (d) => this.d.scheduler.get(d), nowMs);
  }

  /**
   * Gets back the fix commits that earlier stories lost (see lostFixCommits, #1616) from the runs that built them. One run per
   * story and check, also when findings share the story, and at most EARLIER_COMMIT_READS runs per check: the stories never
   * tried or tried longest ago first, so none starves (#1642). A run that waits out its cooldown is passed over, and a run
   * whose tries ran out goes after the story's runs not tried yet (#1667).
   */
  private earlierCommits(findings: Finding[], storyRuns: RunBrief[], target: string, nowMs: number): Promise<Finding[]> {
    return recoverEarlierCommits(
      findings,
      target,
      (e) => this.reads.toRead(fixRunsOf(e, storyRuns).map((b) => b.dirName), nowMs),
      (dirName) => this.loadFixCommit(dirName, nowMs),
      {
        limit: EARLIER_COMMIT_READS,
        yieldEvery: YIELD_EVERY,
        pause: () => new Promise<void>((r) => setImmediate(r)),
        lastTry: (d) => this.reads.lastTry(d),
      },
    );
  }

  /** Failed reads of the changed files, by commit, in this process: how many, and when the last one was (see withChangedFiles). */
  private changedTries = new Map<string, { n: number; at: number }>();

  /**
   * Sets `changed` (the files of the fix commit) on the stories, also the earlier ones, that have a commit but not the files yet. It does not wait for
   * the clock: the clock may start before the read works. A commit shared by findings is read once per check; at most
   * CHANGED_READS per check, the commits tried longest ago (or never) first, so none starves. A commit whose read failed
   * CHANGED_TRIES times in this process is no longer asked about.
   */
  private async withChangedFiles(findings: Finding[], target: string, nowMs: number): Promise<Finding[]> {
    const read = this.d.self?.changed;
    if (!read) return findings;
    const held = new Set<string>();
    const wanted = new Set<string>();
    for (const f of findings) {
      const commits = fixCommitsOf(f, target);
      for (const c of commits.held) held.add(c);
      for (const c of commits.unread) if ((this.changedTries.get(c)?.n ?? 0) < CHANGED_TRIES) wanted.add(c);
    }
    // Commits that no finding holds any more are not remembered.
    for (const commit of [...this.changedTries.keys()]) if (!held.has(commit)) this.changedTries.delete(commit);
    const lastTry = (c: string) => this.changedTries.get(c)?.at ?? 0;
    const order = [...wanted].sort((a, b) => lastTry(a) - lastTry(b) || (a < b ? -1 : a > b ? 1 : 0));
    const files = new Map<string, string[]>();
    for (const commit of order.slice(0, CHANGED_READS)) {
      this.changedTries.set(commit, { n: (this.changedTries.get(commit)?.n ?? 0) + 1, at: nowMs });
      try {
        const list = await read(commit);
        if (list) {
          files.set(commit, list);
          this.changedTries.delete(commit);
        }
      } catch {
        // counted above: tried again at a later check, until CHANGED_TRIES
      }
    }
    return files.size ? withChanged(findings, files, target) : findings;
  }

  /** Open issues with a waiting label that Needs you does not list (see unlisted.ts). Never throws. */
  private waitingUnlisted(now: Date, briefs: RunBrief[], watchers: Seen["watchers"], stories: Set<string>): WaitingUnlisted[] | undefined {
    let listed: readonly { repo: string; issue: number }[] | undefined;
    try { listed = this.d.needsYou?.(); } catch { listed = undefined; }
    return this.unlisted.build(now, () => unlistedCandidates({ watchers, listed: listed!, stories, runState: this.runStateOf(briefs) }), listed);
  }

  /** The newest run of an issue, as `RunState`. Reads a run.json only when asked. */
  private runStateOf(briefs: RunBrief[]): (repo: string, issue: number) => RunState {
    let newest: Map<string, RunBrief> | undefined; // briefs are newest first
    return (repo, issue) => {
      if (!newest) {
        newest = new Map();
        for (const b of briefs) {
          const k = b.githubRepo && b.issue ? `${b.githubRepo.toLowerCase()}#${b.issue}` : undefined;
          if (k && !newest.has(k)) newest.set(k, b);
        }
      }
      const b = newest.get(`${repo.toLowerCase()}#${issue}`);
      if (!b) return "none";
      try {
        const r = this.d.scheduler.get(b.dirName);
        if (!r || r.runId !== b.dirName) return "unknown";
        return r.parkedAt ? "parked" : "open";
      } catch {
        return "unknown";
      }
    };
  }

  /** Saved issue lists for the dead-chain detector (see chains.ts). Never throws. */
  private issueLists(briefs: RunBrief[], watchers: Seen["watchers"], stories: Set<string>): DetectorInput["issueLists"] {
    try {
      return chainLists({ watchers, stories, runState: this.runStateOf(briefs) });
    } catch {
      return undefined;
    }
  }

  /**
   * The area locks the lock tool honours, as the tool judges them: its owner's run.json says "running". A lock whose owner
   * is not alive is an orphan; the monitor counts its age from the check that first saw it (a file time would be the
   * last write of a long step, so every server restart would look like a dead owner).
   */
  private areaLocks(now: Date, activeIds: string[], locks: LockFile[], owners: ReadonlyMap<string, LockRun>, complete: boolean): AreaLock[] {
    const seen = new Map<string, string>();
    const out: AreaLock[] = [];
    for (const lock of locks) {
      const read = owners.get(lock.runId) ?? { unreadable: true as const };
      if ("missing" in read) continue; // the tool ignores the lock
      if ("unreadable" in read) {
        // The tool takes an owner it cannot read as alive (it may be written right now), so the clock starts; only an owner
        // that stays unreadable for the whole interval is reported.
        const orphanSince = this.orphans.get(lock.key) ?? now.toISOString();
        seen.set(lock.key, orphanSince);
        out.push({ repo: lock.repo, areas: lock.areas, at: lock.at, orphanSince });
        continue;
      }
      const owner = read.run;
      if (owner.status !== "running") continue;
      const pid = owner.pid;
      if (activeIds.includes(lock.runId) || (typeof pid === "number" && pid !== process.pid && pidAlive(pid))) {
        out.push({ repo: lock.repo, areas: lock.areas, at: lock.at });
        continue;
      }
      const orphanSince = this.orphans.get(lock.key) ?? now.toISOString();
      seen.set(lock.key, orphanSince);
      out.push({ repo: lock.repo, areas: lock.areas, at: lock.at, orphanSince });
    }
    // A read that was cut short or had gaps did not see every lock: the clocks of the keys it did not see go on.
    if (!complete) for (const [key, since] of this.orphans) if (!seen.has(key) && !locks.some((l) => l.key === key)) seen.set(key, since);
    this.orphans = seen;
    return out;
  }

  /** The stored run of each id (the owners of the locks and the holders of the turn), read one after the other. */
  private async storedRuns(ids: string[]): Promise<Map<string, LockRun>> {
    const out = new Map<string, LockRun>();
    for (const id of ids) out.set(id, await this.storedRun(id));
    return out;
  }

  /** One run from trusted storage by id: the raw record, never `scheduler.get` (which applies markStale) and never a lock's runDir. */
  private storedRun(id: string): Promise<LockRun> {
    const { runsDir } = this.d;
    if (!runsDir) {
      // without a runs folder (tests only): what the scheduler knows
      return Promise.resolve().then((): LockRun => {
        const r = this.d.scheduler.get(id);
        return r ? { run: r } : { missing: true };
      }).catch((): LockRun => ({ unreadable: true }));
    }
    return this.guarded(() => readRunForLock(runsDir, id), { unreadable: true });
  }

  /** Whether each lock's marker is there, keyed `workspace|runId`: only locks that say they have one are looked at. */
  private async markersOf(locks: readonly LockFile[], roots: readonly LockRoot[]): Promise<Map<string, boolean>> {
    const dirOf = new Map(roots.map((r) => [r.workspace, r.dir] as const));
    const out = new Map<string, boolean>();
    for (const l of locks) {
      if (l.marker !== true) continue;
      const ws = lockWorkspaceOf(l.key);
      const key = `${ws}|${l.runId}`;
      const dir = dirOf.get(ws);
      if (out.has(key)) continue;
      // a marker that cannot be looked at counts as there (the tool counts a lock with a marker as live)
      out.set(key, dir === undefined ? true : await this.guarded(() => markerPresent(markerPathIn(dir, l.runId)), true));
    }
    return out;
  }

  /**
   * One read of the trusted storage or of a marker, with a time limit. Only one is in flight: while an earlier one has not
   * settled, the others give `fallback` at once (uncertainty, never a release). A read that ends after its limit is still
   * waited for by the guard, so a stalled disk holds at most one read.
   */
  private async guarded<T>(start: () => Promise<T>, fallback: T): Promise<T> {
    if (this.ioPending) return fallback;
    const work = (async () => start())().then((v): T => v, (): T => fallback);
    const tracked = work.then(() => {
      this.ioPending = undefined;
    });
    this.ioPending = tracked;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), OWNER_READ_MS);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The runs the detectors need, each once, newest write first, at most MAX_RUNS: runs written lately (for restart loops),
   * failed runs, and runs written within the longest look-back of the develop, slow-step and SLO detectors.
   */
  private async collect(briefs: RunBrief[], now: Date, config: MonitorConfig): Promise<RunSummary[]> {
    const t = now.getTime();
    const written = (b: RunBrief) => Date.parse(b.updatedAt);
    const resumedFrom = t - config.restart_loop.within_minutes * 60_000;
    const failedFrom = t - Math.max(config.unexplained_failure.within_hours, config.same_step_failing.within_hours, 1) * HOUR;
    const recentFrom = t - Math.max(config.develop_red.within_hours, config.slow_step.within_hours, sloLookbackHours(config)) * HOUR;
    // The architect's reads are not judged: a failure shows in the session only.
    const picked = briefs
      .filter((b) => !isRefinementRun(b.source))
      .filter((b) => written(b) >= resumedFrom || (b.status === "failed" && Date.parse(b.finishedAt ?? b.startedAt) >= failedFrom) || written(b) >= recentFrom)
      .sort((a, b) => written(b) - written(a))
      .slice(0, MAX_RUNS);
    return this.load(picked);
  }

  private async load(briefs: RunBrief[]): Promise<RunSummary[]> {
    const runs: RunSummary[] = [];
    for (const [i, b] of briefs.entries()) {
      if (i > 0 && i % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r));
      try {
        const run = this.d.scheduler.get(b.dirName);
        if (run) runs.push(run);
      } catch {
        // a run.json that cannot be read is left out
      }
    }
    return runs;
  }

  /** The usual step times: the newest succeeded runs that finished before the look-back, so slow runs never raise their own baseline. Built once an hour. */
  private async usual(briefs: RunBrief[], now: Date, config: MonitorConfig): Promise<DurationHistory> {
    const t = now.getTime();
    const hours = config.slow_step.within_hours;
    const c = this.usualCache;
    if (c && c.hours === hours && t - c.at >= 0 && t - c.at < HOUR) return c.history;
    const before = t - hours * HOUR;
    const done = (b: RunBrief) => Date.parse(b.finishedAt ?? b.startedAt);
    const picked = briefs.filter((b) => b.status === "succeeded" && done(b) < before).sort((a, b) => done(b) - done(a)).slice(0, USUAL_RUNS);
    const history = buildHistory(await this.load(picked));
    this.usualCache = { at: t, hours, history };
    return history;
  }

  /** The test times of the runs on the repository the bug stories go to (without story runs). Read once an hour. Undefined: not known. */
  private async testTimes(briefs: RunBrief[], stories: Set<string>, now: Date, config: MonitorConfig): Promise<TestTimeSample[] | undefined> {
    const target = config.report_to?.toLowerCase();
    if (!target) return undefined;
    const t = now.getTime();
    const c = this.testTimesCache;
    if (c && c.target === target && t - c.at >= 0 && t - c.at < HOUR) return c.samples;
    try {
      const mine = briefs.filter((b) => b.githubRepo?.toLowerCase() === target && !isStoryRun(b, stories));
      const { samples } = await collectTestTimes(mine, now, { read: (b) => readTestTimesFile(b.runDir) });
      this.testTimesCache = { at: t, target, samples };
      return samples;
    } catch {
      return undefined; // the other detectors still run
    }
  }
}
