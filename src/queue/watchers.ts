import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isLocalRepoName } from "../auth/local-name.js";
import type { JiraApproveTarget, JiraPerson } from "./jira-replies.js";
import { botPrAsks, botPrsResolved } from "../bot-prs.js";
import { ciWatchFile, mainReds } from "../ci-watch.js";
import type { Config, WatcherConfig } from "../config.js";
import { selfBuild, selfContains, selfDir } from "../engine/guards.js";
import { changedFiles } from "../monitor/attempts.js";
import { watchDeploys } from "../environments/watch.js";
import { flowDir, parseFlow } from "../flow/load.js";
import { readRateLimit, withGhEnv, type RateReading } from "../github.js";
import { dropIssueStates, storedIssueRepos } from "../issue-states.js";
import { dropIssueList, storedIssueListRepos } from "./issue-list.js";
import { signInWith, withRepoSignIn } from "../monitor/builtin.js";
import { collectNames } from "../monitor/clean.js";
import type { DetectorInput, ErrorBudgetReading, LogLine } from "../monitor/detectors.js";
import { redBranchSources } from "../monitor/incident-check.js";
import { describeEntry, loadGuard, reachesActivity, storiesVerdict } from "../monitor/guard.js";
import { recordStoryMade, storyCounter } from "../monitor/story-ledger.js";
import { activeMutes } from "../monitor/mutes.js";
import { Monitor, type MonitorStoryResult } from "../monitor/monitor.js";
import { runAutonomyAtStart } from "../governance/run-autonomy.js";
import { gapPolicyFor, type GapPolicy } from "../monitor/gap-stories.js";
import type { Incident } from "../monitor/incidents.js";
import { buildLabelFor, Reporter } from "../monitor/report.js";
import type { BuiltinSteps } from "../monitor/story.js";
import { fileUpdateStory, type UpdateStoryResult } from "../monitor/update-story.js";
import type { UpdateState } from "../self-update-state.js";
import type { RunSummary } from "../engine/state.js";
import { type RepoGhIdentity, repoGhIdentity } from "./gh-identity.js";
import { skillGapReady } from "../skills/gap-issues.js";
import { untilAborted, type RepoBudget } from "../reliability/budget.js";
import type { Scheduler } from "./scheduler.js";
import { StatusComments, statusFile } from "./status-comment.js";
import { ensureInstall } from "../data/install.js";
import { factoryHome } from "../flow/load.js";
import type { DiskInput } from "../disk.js";
import { Watcher, type LabelCorrection, type WatcherStatus } from "./watcher.js";
import { investigateFinding } from "../monitor/investigate.js";
import { investigateOpenFaults } from "../product-faults/investigate.js";
import { faultHotfixPolicy } from "../product-faults/hotfix.js";
import { labelNames } from "./status-labels.js";
import { fileFaultStories, pendingFaultStories } from "../product-faults/stories.js";
import { checkFaultFixes } from "../product-faults/verify.js";
import { faultPostmortemFacts, readFaultIncidentInputs } from "../product-faults/incidents.js";
import { redactText } from "../credentials/redact.js";
import { scrub } from "../help/guard.js";

/**
 * Is there a run on record for this story: a finished or parked one, one waiting in the queue or one running? A parked story has lost its
 * build label and every status label, so the runs are what show that a watcher took it.
 */
export function storyHasRun(sched: Pick<Scheduler, "runsMatching" | "queue" | "get">, repo: string, issue: number): boolean {
  const key = String(issue);
  const same = (r: string | undefined): boolean => r?.toLowerCase() === repo.toLowerCase();
  // All runs are searched (a limit would cut the list before the filter). A run folder that cannot be read may be the story's run: the
  // answer is then "unknown", and the caller holds instead of treating the story as untaken.
  const { found, unreadable } = sched.runsMatching((b) => same(b.githubRepo) && b.issue === key);
  if (found.length > 0) return true;
  if (unreadable > 0) throw new Error(`${unreadable} run records cannot be read`);
  const q = sched.queue();
  if (q.pending.some((p) => same(p.githubRepo) && p.issue === key)) return true;
  return q.active.some((a) => {
    const v = sched.get(a.runId)?.vars;
    return same(v?.github_repo) && v?.issue === key;
  });
}

/** The monitor waits at most this long for the budget of one repository. */
const BUDGET_REFRESH_MS = 30_000;
/** A budget request that has run this long is given up and asked again. */
const BUDGET_STALL_MS = 5 * 60_000;

export interface WatcherManagerOptions {
  /** The Foundry account a Jira account id is mapped to; Jira watchers take replies as answers only with it (#1948). */
  jiraPerson?: (accountId: string) => JiraPerson | undefined;
  /** The Foundry account a Linear user id is mapped to (#1747). Without it a Linear watcher takes no replies or approvals. */
  linearPerson?: (userId: string) => JiraPerson | undefined;
  /** Whether a Foundry account may answer a run as its owner, with the right checks (#1747). Without it a Linear watcher takes no answers. */
  linearMayAnswer?: (userId: string, t: JiraApproveTarget) => Promise<boolean>;
  scheduler: Scheduler;
  runsDir: string;
  repo: string;
  config: () => Config;
  areaWait?: (run: RunSummary) => { runId: string; areas: string } | undefined;
  log: (msg: string) => void;
  /** The newest server log lines, for the monitor. */
  serverLog?: () => LogLine[];
  /** The Claude Code CLI of the monitor's investigations (default: the one the engine picks). */
  claudeBin?: string;
  /** Set while the server waits to restart, for the monitor. */
  restart?: () => DetectorInput["restart"];
  /** True while a new version's start is not confirmed: no watcher starts. */
  hold?: () => boolean;
  /** The issues Needs you lists, for the monitor. */
  needsYou?: () => readonly { repo: string; issue: number }[] | undefined;
  /** The free space of the data folder's disk for the monitor (the server sets it; without it no disk is judged). */
  disk?: (percent: number) => Promise<DiskInput | undefined>;
  /** When the server started (the monitor's quiet time counts from here; the Monitor object is made again when its config changes). */
  startedAt?: Date;
  /** Called at the start of every sync(): the server reads the stored watchers again here. */
  beforeSync?: () => void;
  /** While true, sync() starts nothing (no watcher, no monitor): the server confirms its own start first. */
  held?: () => boolean;
  /** While true, sync() stops every watcher and the monitor: the install is retired, or another one was seen (#1044). */
  stopped?: () => boolean;
  /** Asked before a watcher's check of a GitHub repository; true: another install works on it, do not check. */
  otherInstall?: (repo: string) => Promise<boolean>;
  /** The GitHub sign-in of a stored repository (tests replace it). */
  ghIdentity?: (repoId: string) => RepoGhIdentity;
  /** The error budget of a repository (#1032); without it, or without an answer, the normal order holds. */
  reliabilityBudget?: (repo: string, signal?: AbortSignal) => Promise<RepoBudget | undefined>;
  /** Is the run container service answering again (asked fresh)? Passed to every watcher (#1600). */
  containersUp?: () => Promise<boolean>;
  /** A repository watcher was started (server start, or a changed config): saved webhook tickets are given to it again (#1751). Must not throw. */
  watcherStarted?: (id: string) => void;
  /** A check of repository watcher `id` ended, well or not (#2045). Must not throw. */
  checkEnded?: (id: string) => void;
  /** A check of watcher `id` that looked at this webhook ticket ended well (#1751). Must not throw. */
  ticketDone?: (id: string, ticket: string) => void;
  /** Told of the incidents the monitor recorded in a check, once each: the urgent alerts (#1035). */
  onIncidents?: (fresh: Incident[]) => void;
}

/** What a watcher tracks right now, for the next-step records. */
export interface TrackedWatcher {
  watcher: WatcherConfig;
  status: WatcherStatus;
  issues: Watcher["tracked"];
}

/** Keeps running watchers in line with config.watchers (start, stop, restart on change). */
export class WatcherManager {
  private running = new Map<string, { watcher: Watcher; key: string; board: string }>();
  /** The newest error-budget answer of each repository (lower-case name), in memory only (#1274). */
  private readonly budgetReadings = new Map<string, ErrorBudgetReading>();

  /** The budget request of each repository (lower case) that is still running: at most one, so none piles up. */
  private readonly budgetPending = new Map<string, Promise<void>>();

  /**
   * Asks for the budget of every repository with an issue watcher, all at once (the service shares one read of the records),
   * and waits at most BUDGET_REFRESH_MS in all. A repository is not asked again while its request runs. A request that runs
   * longer than BUDGET_STALL_MS is aborted: it ends at once for its caller, and the service stops before it saves or tells
   * anything. Then the next check asks again. A stalled repository never holds back the others. A failure keeps the earlier reading.
   */
  private async refreshBudgets(): Promise<void> {
    if (!this.o.reliabilityBudget) return;
    const repos = new Map(this.o.config().watchers.filter((w) => w.enabled && w.source === "issues").map((w) => [w.github_repo.toLowerCase(), w.github_repo] as const));
    const waiting: Promise<void>[] = [];
    for (const [key, repo] of repos) {
      let pending = this.budgetPending.get(key);
      if (!pending) {
        const ctl = new AbortController();
        const stall = setTimeout(() => ctl.abort(new Error("the budget request took too long")), BUDGET_STALL_MS);
        stall.unref?.();
        const mine: Promise<void> = this.budgetFor(repo, ctl.signal).then(() => undefined, () => undefined).finally(() => {
          clearTimeout(stall);
          if (this.budgetPending.get(key) === mine) this.budgetPending.delete(key);
        });
        this.budgetPending.set(key, mine);
        pending = mine;
      }
      waiting.push(pending);
    }
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), BUDGET_REFRESH_MS); });
    try {
      await Promise.race([Promise.all(waiting), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The error-budget answer for a watcher, remembered for the monitor. An answer worked out earlier than the one kept
   * is not kept (checks that time out can finish late); no answer keeps the earlier reading.
   */
  async budgetFor(repo: string, signal?: AbortSignal): Promise<RepoBudget | undefined> {
    const asked = this.o.reliabilityBudget?.(repo, signal);
    const b = asked ? await untilAborted(asked, signal) : undefined;
    // An answer without `readAt` was not worked out from sound records: it is no reading.
    if (!b?.readAt) return b;
    const at = b.readAt;
    const key = repo.toLowerCase();
    const kept = this.budgetReadings.get(key);
    if (!kept || !(Date.parse(at) < Date.parse(kept.at))) this.budgetReadings.set(key, { repo, at, low: b.low ?? [], ...(b.burning?.length ? { burning: b.burning } : {}), ...(b.edge?.length ? { edge: b.edge } : {}), ...(b.shrink?.length ? { shrink: b.shrink } : {}),...(b.pending?.length ? { pending: b.pending } : {}), ...(b.pendingUnsure ? { pendingUnsure: true } : {}),...(b.unknown ? { unknown: b.unknown } : {}) });
    return b;
  }
  /** The GitHub sign-in of each stored repository that has a running watcher. */
  private identities = new Map<string, RepoGhIdentity>();
  /** Watchers stopped by stopAll() (a drain); read live so a tick still in flight shows up. */
  private drained: Watcher[] = [];

  /** Watchers that were stopped; a check of theirs may still run. */
  private stopping = new Set<Watcher>();

  /** One writer of status comments per repository, shared by its watchers. */
  private boards = new Map<string, StatusComments>();

  /** The monitor (source "monitor"), when one is enabled; it has no repository and no Watcher. */
  private monitor?: { monitor: Monitor; key: string; identity?: RepoGhIdentity };
  /** Monitors that were stopped or replaced; a check of theirs may still run and write the findings. */
  private retired = new Set<Monitor>();
  /** The monitor that was stopped or replaced last: its last check is still the last one while no other has run. */
  private lastMonitor?: Monitor;
  /** The last reading of GitHub's request limit, and when one was last tried (a try counts, so a failing call is not repeated). */
  private rate?: RateReading;
  private rateTried = 0;

  /** The running build, read when the manager is built (the commit the process started with). */
  private self = selfBuild();

  constructor(private o: WatcherManagerOptions) {}

  /** The sign-in of a stored watcher's repository (made once, kept while a watcher uses it); undefined for a watcher of config.yaml. */
  identityOf(cfg: Pick<WatcherConfig, "repoId" | "github_repo">): RepoGhIdentity | undefined {
    if (!cfg.repoId || isLocalRepoName(cfg.github_repo)) return undefined; // a local project has no GitHub sign-in
    let id = this.identities.get(cfg.repoId);
    if (!id) {
      id = this.o.ghIdentity ? this.o.ghIdentity(cfg.repoId) : repoGhIdentity(cfg.repoId, { config: this.o.config, log: this.o.log });
      this.identities.set(cfg.repoId, id);
    }
    return id;
  }

  /** Watchers with the host login share one board per repository; the others (own token or app) have a board of their own. */
  private boardKey(cfg: Pick<WatcherConfig, "github_repo" | "repoId">): string {
    const id = this.identityOf(cfg);
    return !id || id.usesHostLogin() ? cfg.github_repo : `${cfg.github_repo}#${cfg.repoId}`;
  }

  private board(cfg: Pick<WatcherConfig, "github_repo" | "repoId">, key = this.boardKey(cfg)): StatusComments {
    const repo = cfg.github_repo;
    let b = this.boards.get(key);
    if (!b) {
      // a local project's comments live in its story files: no install id there
      const installId = isLocalRepoName(repo) ? undefined : () => ensureInstall(process.env.FACTORY_HOME ?? factoryHome())?.id;
      const shared = { file: statusFile(), publicUrl: () => this.o.config().server.public_url, installId };
      b = new StatusComments(repo, (m) => this.o.log(`[${repo}] ${m}`), key === repo ? shared : { ...shared, key, gh: this.identityOf(cfg) });
      this.boards.set(key, b);
    }
    return b;
  }

  /** Stops the running watchers that are no longer wanted or whose config changed. */
  private stopUnwanted(wanted: Map<string, WatcherConfig>) {
    for (const [id, r] of this.running) {
      const cfg = wanted.get(id);
      if (!cfg || JSON.stringify(cfg) !== r.key || this.boardKey(cfg) !== r.board) {
        r.watcher.stop(true);
        this.stopping.add(r.watcher);
        this.board(r.watcher.cfg, r.board).forget(id);
        this.running.delete(id);
        this.o.log(`[${id}] watcher stopped`);
      }
    }
  }

  sync() {
    this.o.beforeSync?.();
    if (this.o.stopped?.()) {
      this.stopAll();
      this.drained = []; // stopped on purpose: they track nothing, and none of them is late
      return;
    }
    if (this.o.held?.()) return;
    const wanted = new Map(this.o.config().watchers.filter((w) => w.enabled && w.source !== "monitor").map((w) => [w.id, w]));
    // While the server waits to restart, or holds back a new version's start, the running watchers go on (removed or
    // changed ones stop) and no watcher starts; the monitor follows the saved config. The end of the wait calls sync() again.
    if (this.o.restart?.() || this.o.hold?.()) {
      this.stopUnwanted(wanted);
      return this.syncMonitor(this.o.config().watchers.find((w) => w.source === "monitor" && w.enabled));
    }
    this.drained = [];
    this.stopUnwanted(wanted);
    for (const [id, cfg] of wanted) {
      if (this.running.has(id)) continue;
      const board = this.boardKey(cfg);
      const watcher = new Watcher(cfg, {
        ...(this.o.jiraPerson ? { jiraPerson: this.o.jiraPerson } : {}),
        ...(this.o.linearPerson ? { linearPerson: this.o.linearPerson } : {}),
        ...(this.o.linearMayAnswer ? { linearMayAnswer: this.o.linearMayAnswer } : {}),
        scheduler: this.o.scheduler,
        runsDir: this.o.runsDir,
        repo: this.o.repo,
        containersUp: this.o.containersUp,
        dailyBudget: () => (this.o.config().cost_limits ? this.o.config().daily_budget_usd : undefined),
        areaWait: this.o.areaWait,
        log: this.o.log,
        statusComments: this.board(cfg, board),
        otherInstall: this.o.otherInstall && !isLocalRepoName(cfg.github_repo) ? () => this.o.otherInstall!(cfg.github_repo) : undefined,
        publicUrl: () => this.o.config().server.public_url,
        watchers: () => this.o.config().watchers,
        hotfixToMain: () => this.o.config().hotfix_to_main,
        peers: () => this.tracked(),
        config: () => this.o.config(),
        afterCheck: async () => {
          try {
            if (!isLocalRepoName(cfg.github_repo)) await this.noteRateLimit();
          } finally {
            this.o.checkEnded?.(id);
          }
        },
        gh: this.identityOf(cfg),
        // the watcher's own copy: it removes it when it stops
        repoGh: (repoId) => (this.o.ghIdentity ? this.o.ghIdentity(repoId) : repoGhIdentity(repoId, { config: this.o.config, log: this.o.log })),
        skillReady: (run) => skillGapReady(run, this.o.config().skills),
        budget: this.o.reliabilityBudget ? (repo) => this.budgetFor(repo) : undefined,
        ticketDone: (ticket) => this.o.ticketDone?.(id, ticket),
      });
      this.running.set(id, { watcher, key: JSON.stringify(cfg), board });
      watcher.start();
      this.o.log(`[${id}] watching ${cfg.github_repo} (${cfg.source}) every ${cfg.every}`);
      this.o.watcherStarted?.(id);
    }
    // Issue states count only while an enabled issues watcher checks the repository (duplicate ids do not matter here).
    try {
      const watched = new Set(this.o.config().watchers.filter((w) => w.enabled && w.source === "issues").map((w) => w.github_repo));
      for (const repo of storedIssueRepos()) if (!watched.has(repo)) dropIssueStates(repo);
      for (const repo of storedIssueListRepos()) if (!watched.has(repo)) dropIssueList(repo);
    } catch (e) {
      this.o.log(`! issue states: ${(e as Error).message}`);
    }
    // The sign-in of a repository without a running watcher goes (its settings folder too).
    const used = new Set([...this.running.values()].map((r) => r.watcher.cfg.repoId));
    for (const [repoId, identity] of this.identities) {
      if (used.has(repoId)) continue;
      identity.dispose();
      this.identities.delete(repoId);
    }
    this.syncMonitor(this.o.config().watchers.find((w) => w.source === "monitor" && w.enabled));
  }

  /** Starts, stops or restarts the one monitor (same comparison as the watchers). */
  private syncMonitor(cfg?: WatcherConfig) {
    const key = cfg ? JSON.stringify(cfg) : undefined;
    if (this.monitor && this.monitor.key !== key) {
      this.monitor.monitor.stop();
      this.retire(this.monitor.monitor);
      this.disposeAfterCheck(this.monitor);
      this.o.log(`[${this.monitor.monitor.cfg.id}] monitor stopped`);
      this.monitor = undefined;
    }
    if (!cfg || this.monitor) return;
    // Bug stories to a connected repository are written with that repository's own sign-in, not the host's.
    const identity = cfg.reportRepoId ? this.repoIdentity(cfg.reportRepoId) : undefined;
    const reporter = this.makeReporter(cfg.id, (m) => monitor.act(m));
    // Only repositories that are still watched: an old red state of another one would stay forever.
    const ofWatched = <T extends { repo: string }>(list: T[]): T[] => {
      const names = this.watchedRepos();
      return list.filter((r) => names.has(r.repo.toLowerCase()));
    };
    const monitor = new Monitor(cfg, {
      scheduler: this.o.scheduler,
      runsDir: this.o.runsDir,
      watchers: () => this.tracked().map(({ watcher, status, issues }) => ({ cfg: watcher, status, issues })),
      restart: this.o.restart,
      needsYou: this.o.needsYou,
      ciWatch: () => ofWatched(mainReds(ciWatchFile(this.o.runsDir))),
      incidents: {
        ...redBranchSources(this.o.runsDir, () => this.watchedRepos()),
        releaseRepo: () => this.o.config().self_update.repo,
        names: (t) => collectNames(t, this.o.config()),
        gapPolicy: (t) => this.gapPolicy(t),
        // Serious product faults (#1807): read from the fault files; the postmortem and its stories use the repository's own sign-in.
        productFaults: () => readFaultIncidentInputs(this.watchedRepos()),
        productFault: (id, until) => faultPostmortemFacts(id, (t) => redactText(scrub(t, { patterns: this.o.config().help.sensitive_patterns ?? [] }).text), undefined, until),
        repoSignIn: (t, fn) => this.productSignIn(t, fn),
        storyGuard: () => storiesVerdict({ startedAt: this.o.startedAt, cooldownMinutes: this.o.config().monitor.cooldown_minutes }),
        ...(this.o.onIncidents ? { fresh: this.o.onIncidents } : {}),
        ...(identity ? { signIn: signInWith(identity) } : {}),
      },
      botPrs: () => ofWatched(botPrAsks(ciWatchFile(this.o.runsDir))),
      // Asked at every check, not only when an issue watcher reads its issues: the records are local, so a GitHub failure must not hide a spent budget.
      errorBudgets: async () => { await this.refreshBudgets(); return ofWatched([...this.budgetReadings.values()]); },
      budgetRepos: () => this.watchedRepos(), // from the config: a watcher that did not start is still watched
      // The watch after deploys (#1793): the monitor's check is its only clock. It stops with the monitor (`signal`).
      deployWatch: (now, signal) => watchDeploys(now, { log: (m) => this.o.log(`[${cfg.id}] ${m}`), signal }),
      botPrsResolved: () => botPrsResolved(ciWatchFile(this.o.runsDir)),
      thresholds: () => this.o.config().monitor,
      disk: this.o.disk,
      autoDemote: () => this.o.config().governance.auto_demote,
      serverLog: this.o.serverLog,
      rateLimit: () => this.rate,
      beforeCheck: () => this.noteRateLimit(),
      log: this.o.log,
      guard: { startedAt: this.o.startedAt, onLogError: (m) => this.o.log(`[${cfg.id}] ${m}`) },
      self: this.self ? { repo: this.self.repo, contains: (c) => selfContains(c), changed: (c) => changedFiles(c, selfDir()) } : undefined,
      reporter: identity ? withRepoSignIn(reporter, identity, (m) => this.o.log(`[${cfg.id}] ${m}`)) : reporter,
      ...(process.env.FACTORY_NO_MONITOR_MODEL ? {} : {
        productFaults: async (now: Date, left: number, investigations: number) => {
          const n = await investigateOpenFaults(now, {
            max: investigations,
            config: this.o.config,
            names: (t) => collectNames(t, this.o.config()),
            runsDir: this.o.runsDir,
            claudeBin: this.o.claudeBin,
            log: (m) => this.o.log(`[${cfg.id}] ${m}`),
          });
          if (n) monitor.act(`${n} product faults investigated`);
          // Stories of the faults judged a bug (#1804): the guard, the limits and the autonomy level apply, and are asked again before each create.
          // The calls are the ones of this check that the Reporter has not spent (one budget for the whole check).
          let calls = left;
          const r = await fileFaultStories(now, {
            config: this.o.config,
            names: (t) => collectNames(t, this.o.config()),
            guard: () => storiesVerdict({ startedAt: this.o.startedAt, cooldownMinutes: this.o.config().monitor.cooldown_minutes }),
            policy: (t) => this.gapPolicy(t),
            tookRun: (t, n) => storyHasRun(this.o.scheduler, t, n),
            signIn: async (t, fn) => {
              const w = this.o.config().watchers.find((x) => x.enabled && x.source === "issues" && x.github_repo.toLowerCase() === t.toLowerCase());
              const id = w ? this.identityOf(w) : undefined;
              return id ? withGhEnv(await id.prepare(), fn) : fn();
            },
            act: (m) => monitor.act(m),
            log: (m) => this.o.log(`[${cfg.id}] ${m}`),
            record: (e, at) => recordStoryMade(e, { ...(at ? { at } : {}), onLogError: (m) => this.o.log(`[${cfg.id}] ${m}`) }),
            budget: { left: () => Math.max(0, calls), spend: (c) => { calls -= c; } },
            guardOptions: { patterns: this.o.config().help.sensitive_patterns ?? [] },
          });
          if (r.made) monitor.act(`${r.made} bug stories made for product faults`);
          // After the release (#1806): a fault is checked for a quiet window; its story is closed when it stays quiet, reopened when it comes back.
          // The sign-in is strict: without the repository's own eligible identity nothing is written (no fallback to ambient credentials).
          await checkFaultFixes(now, {
            clock: () => new Date(),
            config: this.o.config,
            guard: () => storiesVerdict({ startedAt: this.o.startedAt, cooldownMinutes: this.o.config().monitor.cooldown_minutes }),
            policy: (t) => this.gapPolicy(t),
            signIn: async (t, fn) => {
              const w = this.o.config().watchers.find((x) => x.enabled && x.source === "issues" && x.github_repo.toLowerCase() === t.toLowerCase());
              const id = w ? this.identityOf(w) : undefined;
              if (!id) throw new Error(`no eligible sign-in for ${t}`);
              return withGhEnv(await id.prepare(), fn);
            },
            act: (m) => monitor.act(m),
            log: (m) => this.o.log(`[${cfg.id}] ${m}`),
            budget: { left: () => Math.max(0, calls), spend: (c) => { calls -= c; } },
          });
        },
      }),
    });
    this.monitor = { monitor, key: key!, identity };
    monitor.start();
    this.o.log(`[${cfg.id}] monitoring the Foundry every ${cfg.every}`);
  }

  /** Runs `fn` with the sign-in of the repository's own issues watcher. Strict: without an eligible identity it throws, and nothing is written with ambient credentials. */
  private async productSignIn<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const w = this.o.config().watchers.find((x) => x.enabled && x.source === "issues" && x.github_repo.toLowerCase() === repo.toLowerCase());
    const id = w ? this.identityOf(w) : undefined;
    if (!id) throw new Error(`no eligible sign-in for ${repo}`);
    return withGhEnv(await id.prepare(), fn);
  }

  /** The build label of the repository, and whether its autonomy level lets a story be built (the level of the watcher's flow). */
  gapPolicy(repo: string): GapPolicy {
    const watchers = this.o.config().watchers;
    const watcher = watchers.find((w) => w.enabled && w.source === "issues" && w.github_repo.toLowerCase() === repo.toLowerCase());
    const flow = watcher?.flow ?? "default";
    const level = runAutonomyAtStart({ githubRepo: repo, flow }).autonomy.level;
    // The hotfix labels of the flow when its hotfix path is on: a story whose build label is one of them is not made (#1805).
    // The status labels show that a run started on a story, so a late label call never restores the build label of a story a run has taken.
    return {
      ...gapPolicyFor(level, buildLabelFor(watchers, repo)),
      hotfix: faultHotfixPolicy(this.o.config(), this.o.repo, repo).labels ?? [],
      status: watcher ? Object.values(labelNames(watcher)) : [],
    };
  }

  /** The repositories with an enabled issues watcher, in lower case. */
  private watchedRepos(): Set<string> {
    return new Set(this.o.config().watchers.filter((w) => w.enabled && w.source === "issues").map((w) => w.github_repo.toLowerCase()));
  }

  private repoIdentity(repoId: string): RepoGhIdentity {
    return this.o.ghIdentity ? this.o.ghIdentity(repoId) : repoGhIdentity(repoId, { config: this.o.config, log: this.o.log });
  }

  /** A stopped monitor's sign-in goes when its check in flight is done. */
  private disposeAfterCheck({ monitor, identity }: { monitor: Monitor; identity?: RepoGhIdentity }) {
    if (!identity) return;
    const busy = monitor.busy();
    if (busy) void busy.then(() => identity.dispose());
    else identity.dispose();
  }

  /** What writes bug stories, for the monitor and the self-update. `target` replaces `monitor.report_to`. */
  private makeReporter(id: string, act: (msg: string) => void, target?: string): Reporter {
    const onError = (m: string): void => this.o.log(`[${id}] ${m}`);
    const counter = storyCounter(onError);
    return new Reporter({
      config: () => ({ ...this.o.config().monitor, ...(target ? { report_to: target } : {}) }),
      buildLabel: (r) => buildLabelFor(this.o.config().watchers, r),
      names: (t) => collectNames(t, this.o.config()),
      builtinSteps: () => this.builtinSteps(),
      rateLimit: () => this.rate,
      guard: () => storiesVerdict({ startedAt: this.o.startedAt, cooldownMinutes: this.o.config().monitor.cooldown_minutes }),
      mutes: (now) => activeMutes(loadGuard(), now),
      reserve: counter.reserve,
      release: counter.release,
      record: (e) => {
        counter.record(e);
        if (reachesActivity(e)) act(describeEntry(e));
      },
      log: this.o.log,
      pendingFaults: () => pendingFaultStories(),
      ...(process.env.FACTORY_NO_MONITOR_MODEL ? {} : {
        investigate: (f, target, now) => investigateFinding(f, target, now, {
          config: this.o.config,
          names: (t) => collectNames(t, this.o.config()),
          runsDir: this.o.runsDir,
          claudeBin: this.o.claudeBin,
          serverLog: this.o.serverLog,
          log: (m) => this.o.log(`[${id}] ${m}`),
        }),
      }),
    });
  }

  /** The bug story of a self-update whose tests failed for good; it needs no monitor. Goes to `storyTo` (a local project; only the starter's environment gives it), else `report_to`, else to the self-update's repository. */
  async updateStory(state: UpdateState, storyTo?: string): Promise<UpdateStoryResult> {
    const cfg = this.o.config();
    const target = (storyTo && isLocalRepoName(storyTo) ? storyTo : undefined) ?? cfg.monitor.report_to ?? cfg.self_update.repo;
    if (!target) return { ok: false, code: "no_target" };
    const reporter = this.makeReporter("self-update", (m) => this.monitorAct(m), target);
    // The own repository as the inferred target: its record's sign-in, as for the monitor.
    const repoId = target === cfg.monitor.report_to ? cfg.watchers.find((w) => w.reportRepoId)?.reportRepoId : undefined;
    const identity = repoId ? this.repoIdentity(repoId) : undefined;
    try {
      return await fileUpdateStory(state, { reporter: identity ? withRepoSignIn(reporter, identity, this.o.log) : reporter, target });
    } finally {
      identity?.dispose();
    }
  }

  /**
   * Runs `fn` for `monitor.report_to` with that repository's own sign-in (the one of `updateStory`), disposed afterwards.
   * Undefined without `monitor.report_to`. `fn` makes its GitHub calls through `signIn`; a sign-in that cannot be prepared rejects.
   */
  async withReportRepo<T>(fn: (target: string, policy: GapPolicy, signIn: <R>(call: () => Promise<R>) => Promise<R>) => Promise<T>): Promise<T | undefined> {
    const cfg = this.o.config();
    const target = cfg.monitor.report_to;
    if (!target) return undefined;
    const repoId = cfg.watchers.find((w) => w.reportRepoId)?.reportRepoId;
    const identity = repoId ? this.repoIdentity(repoId) : undefined;
    try {
      return await fn(target, this.gapPolicy(target), identity ? signInWith(identity) : (call) => call());
    } finally {
      identity?.dispose();
    }
  }

  /** When the server started, if it told us. */
  get startedAt(): Date | undefined {
    return this.o.startedAt;
  }

  /**
   * Runs `fn` when no check of the monitor is in flight: the running monitor's, and the checks of monitors that were stopped or
   * replaced meanwhile. `fn` runs at once after the last wait, so it may read, change and save a file with no await in it.
   */
  async monitorIdle<T>(fn: () => T): Promise<T> {
    for (;;) {
      const busy: Promise<void>[] = [];
      for (const m of [...(this.monitor ? [this.monitor.monitor] : []), ...this.retired]) {
        const b = m.busy();
        if (b) busy.push(b);
        else this.retired.delete(m);
      }
      if (!busy.length) return fn();
      await Promise.allSettled(busy);
    }
  }

  /** True while a check of a watcher or monitor runs, also of one that was stopped (#1098): it may still write. */
  checksBusy(): boolean {
    for (const w of this.stopping) if (!w.busy()) this.stopping.delete(w);
    const monitors = [...(this.monitor ? [this.monitor.monitor] : []), ...this.retired];
    return this.stopping.size > 0 || [...this.running.values()].some((r) => r.watcher.busy()) || monitors.some((m) => !!m.busy());
  }

  /** Is a monitor running (enabled in the watchers)? */
  monitorRunning(): boolean {
    return !!this.monitor;
  }

  /** When the monitor last finished a check, as far as this process knows (also after the monitor was stopped). Undefined: none since the start. */
  monitorLastCheck(): string | undefined {
    return this.monitor?.monitor.status.lastTick ?? this.lastMonitor?.status.lastTick;
  }

  /** "Make a story now" through the running monitor; "not_running" when none runs. A monitor replaced meanwhile still finishes the call. */
  async storyNow(hash: string, by: string): Promise<MonitorStoryResult | { ok: false; code: "not_running" }> {
    const m = this.monitor?.monitor;
    return m ? m.storyNow(hash, by) : { ok: false, code: "not_running" };
  }

  /** Puts a line in the monitor's recent activity; does nothing when no monitor runs. */
  monitorAct(msg: string) {
    this.monitor?.monitor.act(msg);
  }

  private steps?: BuiltinSteps;

  /** The step ids of every built-in flow by flow name (read once): bug stories name only these. */
  private builtinSteps(): BuiltinSteps {
    if (this.steps) return this.steps;
    const dir = flowDir("builtin", this.o.repo);
    const steps: BuiltinSteps = {};
    try {
      for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
        try {
          const flow = parseFlow(readFileSync(join(dir, file), "utf8"), file);
          steps[flow.name] = flow.steps.map((s) => s.id);
        } catch {
          // a file that does not parse is skipped
        }
      }
    } catch {
      // no built-in flows folder: no step is named
    }
    return (this.steps = steps);
  }

  /** After a watcher's check, with a monitor on: read GitHub's request limit, at most once a minute. Never throws. */
  private async noteRateLimit() {
    if (!this.monitor || Date.now() - this.rateTried < 60_000) return;
    this.rateTried = Date.now();
    const own = await readRateLimit();
    // Runs may act as the bot (a token in an env var): its limit is its own, listed as "bot:core" and so on.
    const name = this.o.config().bot.gh_token_env;
    const token = name ? process.env[name] : undefined;
    const bot = token ? await readRateLimit(4_000, { GH_TOKEN: token }, "bot:") : undefined;
    if (!own && !bot) return;
    this.rate = { at: (own ?? bot)!.at, resources: { ...(own?.resources ?? {}), ...(bot?.resources ?? {}) } };
  }

  statuses(): (WatcherConfig & { status?: WatcherStatus })[] {
    return this.o.config().watchers.map((cfg) => ({
      ...cfg,
      status: cfg.source === "monitor" ? this.monitor?.monitor.status : this.running.get(cfg.id)?.watcher.status,
    }));
  }

  /** Every watcher that runs, or (after stopAll) the ones that were stopped; status and issues are read live. */
  tracked(): TrackedWatcher[] {
    const list = this.running.size ? [...this.running.values()].map((r) => r.watcher) : this.drained;
    return list.map((w) => ({ watcher: w.cfg, status: w.status, issues: w.tracked }));
  }

  private kickTimers = new Map<string, NodeJS.Timeout>();

  /**
   * A run on this repository finished: its watchers check right away (after a moment, so the
   * finished run's labels are updated first) — the next story, a resume or a retry needs no wait.
   */
  kickRepo(githubRepo: string, delayMs = 3000) {
    clearTimeout(this.kickTimers.get(githubRepo));
    const t = setTimeout(() => {
      this.kickTimers.delete(githubRepo);
      for (const r of this.running.values()) if (r.watcher.cfg.github_repo === githubRepo) r.watcher.kick();
    }, delayMs);
    t.unref?.();
    this.kickTimers.set(githubRepo, t);
  }

  /**
   * Starts the check of a running repository watcher now, without waiting for it (a signed webhook, #1751). A call during a running check
   * queues one more check. False when the watcher is not running or its set of tickets is full.
   */
  kickNow(id: string, ticket?: string): boolean {
    const r = this.running.get(id);
    return r ? r.watcher.kick(ticket) : false;
  }

  /** The label correction of self-healing, by the running watcher `id` (see `Watcher.correctStatusLabel`). */
  async correctStatusLabel(id: string, issue: number, runId: string, o: { may: () => boolean; dryRun?: boolean }): Promise<LabelCorrection> {
    const r = this.running.get(id);
    return r ? r.watcher.correctStatusLabel(issue, runId, o) : "refused";
  }

  async runNow(id: string) {
    if (this.monitor?.monitor.cfg.id === id) {
      await this.monitor.monitor.tick(true);
      return this.monitor.monitor.status;
    }
    const r = this.running.get(id);
    if (!r) throw new Error(`watcher "${id}" is not running`);
    await r.watcher.tick();
    return r.watcher.status;
  }

  /** Stops the watchers; the monitor too, unless `keepMonitor` (it watches the drain of a new version). */
  stopAll(keepMonitor = false) {
    this.drained = [...this.running.values()].map((r) => r.watcher);
    for (const r of this.running.values()) {
      r.watcher.stop();
      this.stopping.add(r.watcher);
    }
    this.running.clear();
    for (const identity of this.identities.values()) identity.dispose();
    this.identities.clear();
    if (keepMonitor) return;
    if (this.monitor) {
      this.monitor.monitor.stop();
      this.retire(this.monitor.monitor);
      this.disposeAfterCheck(this.monitor);
    }
    this.monitor = undefined;
  }

  /** Keeps a stopped monitor only while its check still runs. */
  private retire(m: Monitor) {
    this.lastMonitor = m;
    const b = m.busy();
    if (!b) return;
    this.retired.add(m);
    void b.then(() => this.retired.delete(m));
  }

  /** The server freed the area locks of these repositories (lock folder names): the monitor closes their orphan-lock findings at its next check. */
  locksFreed(repos: string[]) {
    this.monitor?.monitor.locksFreed(repos);
  }
}
