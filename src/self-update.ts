import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { githubKey, tryParseRepoUrl } from "./auth/repo-url.js";
import { loadRepoVars, type SelfUpdateConfig } from "./config.js";
import { redactText } from "./credentials/redact.js";
import { cleanLine } from "./errors.js";
import { findingsFile } from "./monitor/findings.js";
import { recordRelease, releasesFile } from "./reliability/record.js";
import type { UpdateStoryResult } from "./monitor/update-story.js";
import { loadSensitiveRetry, recordRepair } from "./monitor/repair-log.js";
import { runWithTries } from "./self-update-step-tries.js";
import { ALONE_LIMIT_MS, rerunAlone, type Rerun } from "./self-update-rerun.js";
import {
  COUNT_EVERY_MS, ChannelResolver, NoteChecker, candidates, channelFileFor, ghChannel, isMarkedBad, loadChannelRecord, monitorFresh, observeFiles, publishVerdicts,
  type Channel, type ChannelGh,
} from "./self-update-channel.js";
import { UpdateStatusTracker, compareMain, type OffReason, type UpdateStatus } from "./self-update-status.js";
import {
  SELF_UPDATE_SLOT_WAIT_SEC, TESTED_DIR, countTestFiles, detectTestCmd, failingTests, hung, lastAttempt, releaseRecord, slotPostponed, slotStep, smokeStep, testProgress, updaterCmds,
} from "./self-update-tests.js";
import { versionLabel } from "./release/commit-tag.js";
import {
  addReport, branchOf, DEFAULT_STEPS, foundryDir, git, gitErrorLine, headOf, mergeInPlace, isClean, killSteps, loadUpdateState, readVersion, rollBack, runStep, short, START_TRIES, TEST_TRIES, updateFile, updateState,
  type FailStage, type RetryStage, type UpdateState, type UpdateStep,
} from "./self-update-state.js";
import { aboutTime, laterDue, laterExpired, looksLikeLoad, scheduleLater, type TryOutcome } from "./self-update-later.js";
import { calmLoad, loadPerCore } from "./ops/governor.js";
import type { RunImageFetch } from "./containers/images.js";
import { readPackageVersion, writeKeptVersion } from "./containers/run-image.js";
import { SELF_UPDATE_STAGE } from "./containers/requests.js";
import { buildStamp, RESTART_CODE } from "./supervise.js";
import { compareCodeUnits } from "./code-unit-order.js";

export const CHECK_EVERY_MS = 300_000;
/** The longest a health restart waits for one new look at a saved tested update. */
export const UPDATE_LOOK_MS = 5 * 60_000;
/** How long a drained update waits for a calm machine, with no run active, before the drain is given up. */
const CALM_WAIT_MS = 15 * 60_000;
export /** A time limit in words: "30 minutes", "1 minute", "2 seconds". */
const spell = (ms: number) => {
  const [n, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), "minute"] : [Math.max(1, Math.round(ms / 1000)), "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
};
const RETRY_WAIT_MS = 20 * 60_000;
/** The longest wait between two tries to file a bug story. */
export const MAX_STORY_WAIT_MS = 6 * 3_600_000;

export type UpdateReason = "broken_state" | "needs_repair" | "not_git" | "unsupervised" | "wrong_repo" | "unreachable"
  | "not_main" | "local_changes" | "no_fast_forward" | "failed_before" | "building" | "runs" | "retry_wait" | "slot_wait" | "calm_wait" | "needs_restart" | "restart_wait"
  | "no_good_release" | "notes_unreadable" | "marked_bad" | "later_wait" | "later_calm" | "image_wait";

/** An active run that makes no progress: it waits for a code-area lock, or nothing of it changed for a long time. */
export interface StuckRun {
  runId: string;
  why: "area_lock" | "quiet";
}

export interface UpdateView {
  version?: { commit: string; date: string; tag?: string };
  update?: { waiting: boolean; commit?: string; text: string };
  /** The same state in fields: commits, times, counts and fixed words only. */
  status?: UpdateStatus;
}

export interface UpdaterOptions {
  /** For tests: the wait between two tries of a step of the in-place install. */
  stepRetryWaitMs?: number;
  config: () => SelfUpdateConfig;
  /** Self-update never runs, whatever the settings say (a container: updates come from the image). */
  offBecause?: OffReason;
  /** The queue only. */
  idle: () => boolean;
  /** Called once, when a tested update waits: no new runs start. */
  drain: () => void;
  beforeExit: () => void;
  /** Restarts after an install, in place of `beforeExit` and the exit (a side-by-side start, #1112). */
  restart?: () => void;
  log:(m: string) => void;
  /** Called at every change of `busy()` (the install); when it turns true, before the first step of the install. */
  busyChanged?: () => void;
  /** The active runs that are stuck; `all`: every active run is stuck. */
  stuck?: () => { runs: StuckRun[]; all: boolean };
  /** Stops these runs so that they can be resumed after the restart. True when they ended. */
  interrupt?: (runIds: string[]) => Promise<boolean>;
  /** Files the bug story of a commit whose tests failed for good. Without it, no story is owed. */
  fileStory?: (state: UpdateState) => Promise<UpdateStoryResult>;
  /** The test commands configured for the repository outside its code (the watchers). A throw means: run the tests. */
  projectTestCmds?: () => readonly string[];
  /** How many test slots the tests of an update share with the other test runs (1 or more). Default 2. */
  testSlots?: () => number;
  /** Every test slot that may be in use: the failing tests run again alone hold them all. Default: `testSlots`. */
  allTestSlots?: () => number;
  /**
   * The run image of a new version (#1463). When `needed()`, a tested commit is switched to only after `fetch()` made its image
   * available. The container service reads the commit from the stage folder this updater checks it out into; the updater never
   * touches Docker. A failure keeps the running version. Without it nothing is fetched.
   */
  runImage?: { needed: () => boolean; fetch: () => Promise<RunImageFetch> };
  /** When the monitor's last good check ran. Without it, no running time counts for a good note. */
  monitorOkAt?: () => Date | undefined;
  // for tests:
  channelGh?: ChannelGh;
  findingsFile?: string;
  channelFile?: string;
  testCmd?: (cwd: string) => Promise<string | undefined> | string | undefined;
  slot?: { waitSec?: number; slots?: number; pollMs?: number; silenceSec?: number } | false;
  dir?: string;
  file?: string;
  steps?: UpdateStep[];
  originRepo?: (url: string) => string | undefined;
  redact?: (text: string) => string;
  guarded?: boolean;
  exit?: (code: number) => void;
  everyMs?: number;
  checkEveryMs?: number;
  retryWaitMs?: number;
  now?: () => number;
  /** Is the machine calm enough for a second start of a version that did not start (default: the load governor's rule)? */
  calm?: () => boolean;
  /** How long a drained update waits for that, with no run active (default 15 minutes). */
  calmWaitMs?: number;
  /** Does the supervisor guard a second start of a commit (default: it set FACTORY_START_RETRY)? Without it a failed start is final. */
  startRetry?: boolean;
}

type Check =
  | { kind: "none" }
  | { kind: "blocked"; reason: UpdateReason; commit?: string }
  /** `auto`: an automatic retry of a failure that looked like load (#1015); `stage()` admits it. */
  | { kind: "stage"; commit: string; try: number; auto?: true }
  /** `tip`: the newer main, when an older tested commit is installed first. */
  | { kind: "ready"; commit: string; head: string; tip?: string };

/** What the skip check knows about a commit, or why it cannot be trusted to skip the tests. */
type Known = { doubt: string } | { tree: string; cmds: string[]; project: string[] };

const STAGE_TEXT: Record<FailStage, string> = {
  install: "its install failed",
  build: "its build failed",
  test: "its tests failed",
  apply: "it could not be installed",
  start: "it did not start healthy",
};

/** The failed start of this commit, which building it again must not forget. */
const startFailureOf = (s: UpdateState, commit: string): UpdateState["failed"] => (s.failed?.commit === commit && s.failed.stage === "start" ? s.failed : undefined);

const STEP_LABEL: Record<RetryStage, string> = { setup: "set-up", install: "install", build: "build", test: "test" };
const SETUP_TEXT = "the folder to build it in could not be set up";
const RETRY_TEXT: Record<RetryStage, string> = { setup: SETUP_TEXT, install: STAGE_TEXT.install, build: STAGE_TEXT.build, test: STAGE_TEXT.test };

/** Checks main of the Foundry's own repository and, when it is safe, builds, tests and installs it, then restarts. */
export class SelfUpdater {
  private dir: string;
  private file: string;
  private steps: UpdateStep[];
  private version: UpdateView["version"];
  private versionSaid = false;
  private timer?: NodeJS.Timeout;
  private inflight?: Promise<void>;
  private working = false;
  private stopped = false;
  private offSaid = false;
  private drained = false;
  private lastCheck = 0;
  private lastLogged = "";
  private update: UpdateView["update"];
  private lastStuck = "";
  private stuckText = "";
  private runsCommit?: string;
  private lastNotStopped = false;
  /** `commit|reason` of the waits for a bug story that were logged. */
  private storyWaits = new Set<string>();
  /** Since when a drained update with no active run waits for a calm machine, and for which commit. */
  private busySince?: { commit: string; at: number };
  private lastAhead = "";
  /** The tested commit whose run image is on this computer (#1463). In memory only: after a restart the check is made again. */
  private imageOk?: string;
  /** The last failed fetch of a run image: the commit, when, and why. */
  private imageFail?: { commit: string; at: number; error: string };
  /** Why a health restart was asked for. From then on nothing new is built: the restart comes first. */
  private restartFor?: string;
  /** The commit that is being built and tested. */
  private staging?: string;
  /** A health restart waits for one new look at this saved tested commit. */
  private look?: { commit: string; since: number };
  /** Why the last postponed tests did not start, and how long they waited. */
  private postponed = { cause: "no test slot came free", waitedMs: 0 };
  private tracker: UpdateStatusTracker;
  /** The commit of main the last check saw, and the checkout's head then. */
  private seen?: { main: string; head: string };

  private channelGh: ChannelGh;
  private channels: ChannelResolver;
  private notes: NoteChecker;
  private channelFile: string;
  private channelSaid?: Channel;
  private blindSaid = false;
  /** The last look at the running version, and the last try to publish verdicts. */
  private observedAt?: number;
  private publishedAt?: number;

  constructor(private o: UpdaterOptions) {
    this.tracker = new UpdateStatusTracker(() => this.now());
    this.dir = o.dir ?? foundryDir();
    this.file = o.file ?? updateFile();
    this.steps = o.steps ?? DEFAULT_STEPS;
    this.version = readVersion(this.dir);
    this.channelGh = o.channelGh ?? ghChannel();
    this.channels = new ChannelResolver(this.channelGh, () => this.now());
    this.notes = new NoteChecker(this.channelGh, () => this.now(), (m) => this.say(m));
    this.channelFile = o.channelFile ?? channelFileFor(this.file);
  }

  start(): void {
    this.stopped = false;
    if (this.version && !this.versionSaid) {
      this.versionSaid = true;
      this.say(`self-update: running ${versionLabel(this.version.commit, this.version.tag)}`);
    }
    if (this.o.offBecause) {
      // no timer, no observation, no check
      this.tracker.off(this.o.offBecause);
      if (!this.offSaid) {
        this.offSaid = true;
        this.say("self-update: off in a container; updates come from the image (change the image tag)");
      }
      return;
    }
    this.observe();
    // apart from the round: a build and test can hold a round for a long time
    this.timer = setInterval(() => {
      this.observe();
      void this.tick();
    }, this.o.everyMs ?? 15_000);
    this.timer.unref();
  }

  /** The server goes on after a restart that did not happen: forgets the drain and starts the checks again. */
  reopen(): void {
    this.drained = false;
    this.busySince = undefined;
    this.restartFor = undefined;
    this.look = undefined;
    clearInterval(this.timer);
    this.start();
  }

  /** Judges the running version for its update note (at most once a minute). Synchronous; never throws. */
  observe(): void {
    try {
      const cfg = this.o.config();
      if (!cfg.enabled || !cfg.repo || !this.version) {
        this.observedAt = undefined;
        return;
      }
      const now = this.now();
      if (this.observedAt !== undefined && now - this.observedAt < COUNT_EVERY_MS) return;
      // the first look of a process adds no time
      const elapsedMs = this.observedAt === undefined ? 0 : now - this.observedAt;
      this.observedAt = now;
      const monitorOkAt = this.o.monitorOkAt?.();
      // the channel is known after the first round; until then nothing is judged (a stable install never counts running time)
      const early = this.channels.known(cfg) === "early";
      const record = observeFiles({
        file: this.channelFile, findingsFile: this.o.findingsFile ?? findingsFile(), commit: this.version.commit,
        state: loadUpdateState(this.file).state, monitorOkAt, elapsedMs, now, early,
      });
      const blind = !!record.trial && elapsedMs > 0 && !monitorFresh(monitorOkAt, now) && early;
      if (blind && !this.blindSaid) this.say("self-update: no running time counts for a good note: the monitor is off or its last good check is too old");
      this.blindSaid = blind;
    } catch (e) {
      this.say(`self-update: the running version could not be judged (${this.safe(String((e as Error)?.message ?? e)).slice(0, 120)})`);
    }
  }

  private async channel(cfg: SelfUpdateConfig): Promise<Channel> {
    const { channel, why } = await this.channels.resolve(cfg);
    if (channel !== this.channelSaid) {
      this.channelSaid = channel;
      this.say(`self-update: this Foundry takes the ${channel} channel (${why})`);
    }
    return channel;
  }

  /** On `early`: sends the verdicts that are due. Never throws. */
  private async publishDue(): Promise<void> {
    const cfg = this.o.config();
    const now = this.now();
    if (!cfg.repo || (this.publishedAt !== undefined && now - this.publishedAt < (this.o.checkEveryMs ?? CHECK_EVERY_MS))) return;
    this.publishedAt = now;
    if (!loadChannelRecord(this.channelFile).pending.length) return;
    if ((await this.channels.resolve(cfg)).channel !== "early" || this.stopped) return;
    await publishVerdicts({
      file: this.channelFile, repo: cfg.repo, gh: this.channelGh, now: () => this.now(),
      go: () => !this.stopped && this.o.config().enabled, say: (m) => this.say(m),
    });
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    killSteps();
  }

  /**
   * The install runs (in place): other restarts wait. Not while it builds and tests: a restart stops that, and the try runs again.
   * Only a health restart waits for build and tests, for a limited time (`holdsRestart()`).
   */
  busy(): boolean {
    return this.working;
  }

  /** A health restart was asked for. A saved tested update that is not drained yet is looked at once more, without the pause between checks. */
  restartDue(reason: string): void {
    if (this.restartFor !== undefined) return;
    this.restartFor = reason;
    const cfg = this.o.config();
    if (!cfg.enabled || !cfg.repo || this.drained) return;
    const { tested, pending } = loadUpdateState(this.file).state;
    if (tested && !pending) this.look = { commit: tested.commit, since: this.now() };
  }

  /** What a health restart should wait for: the build and tests that run, or the one new look that is still to come. */
  holdsRestart(): string | undefined {
    if (this.staging) return `${short(this.staging)} is being built and tested`;
    if (this.look && !this.drained && this.now() - this.look.since < UPDATE_LOOK_MS) return `${short(this.look.commit)} is tested and is looked at again before the restart`;
    return undefined;
  }

  view(): UpdateView {
    const status = this.tracker.view(loadUpdateState(this.file).state.updated);
    return { ...(this.version ? { version: this.version } : {}), ...(this.update ? { update: this.update } : {}), status };
  }

  /** One round. Never throws; one at a time. `force`: check now, not only every few minutes. */
  tick(force = false): Promise<void> {
    return (this.inflight ??= this.round(force).catch((e) => this.say(`self-update: stopped by an unexpected error (${cleanLine(String((e as Error)?.message ?? e)).slice(0, 120)})`)).finally(() => { this.inflight = undefined; }));
  }

  private setWorking(working: boolean) {
    this.working = working;
    try {
      this.o.busyChanged?.();
    } catch {
      // a hook that fails must not stop the update
    }
  }

  /** An update drained the queue and the updater restarts the server once no run is active. */
  waitsToInstall(): boolean {
    return this.drained;
  }

  private say(m: string) {
    try {
      this.o.log(m);
    } catch {
      // a log that fails must not stop the update
    }
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** How long the wait before the next try of a commit still lasts. A time that cannot be read is due now. */
  private waitLeft(at: string): number {
    const t = Date.parse(at);
    return Number.isNaN(t) ? 0 : Math.max(0, t + (this.o.retryWaitMs ?? RETRY_WAIT_MS) - this.now());
  }

  private async round(force: boolean): Promise<void> {
    if (this.stopped || this.o.offBecause) return;
    let cfg = this.o.config();
    // before the early returns below: neither a drain that waits nor the time between two checks may delay a bug story
    if (cfg.enabled && cfg.repo && this.o.fileStory) {
      await this.reportDue();
      if (this.stopped) return;
      cfg = this.o.config();
    }
    if (cfg.enabled && cfg.repo) {
      await this.publishDue();
      if (this.stopped) return;
      cfg = this.o.config();
    }
    if (!cfg.enabled || !cfg.repo) {
      this.look = undefined;
      this.update = undefined;
      this.tracker.off();
      // switched off while it waited to restart: finish the drain on the unchanged version once the active runs are done
      if (this.drained && (await this.runsDone())) this.leave();
      return;
    }
    // a tested update waits for the runs: nothing to look at until the queue is idle, unless every active run is stuck
    if (this.drained && !this.o.idle()) {
      this.busySince = undefined;
      const s = this.stuckNow();
      this.noteStuck(s);
      if (!s.all) return;
    }
    const now = this.now();
    if (!force && !this.drained && !this.look && now - this.lastCheck < (this.o.checkEveryMs ?? CHECK_EVERY_MS)) return;
    this.lastCheck = now;

    let res: Check;
    try {
      res = await this.check(cfg.repo);
    } finally {
      // whatever it found: the health restart had its one look. When the update is ready, the drain below holds on to it.
      this.look = undefined;
    }
    // for the reliability targets (#1031): a new commit of main is noted when it is first seen, an install closes the earlier ones
    recordRelease(releasesFile(dirname(this.file)), { main: this.seen?.main, running: this.version?.commit, installedAt: loadUpdateState(this.file).state.updated?.at, now: new Date(this.now()) });
    // for the status only, against the running commit: the checkout may have moved since the start
    const seen = this.seen;
    this.tracker.main(seen && this.version ? await compareMain(this.dir, this.version.commit, seen.main, seen.head) : undefined);
    if (this.stopped) return;
    if (!this.o.config().enabled) return this.set(undefined); // switched off while it looked: the next round cleans up
    if (res.kind === "none") this.set(undefined);
    else if (res.kind === "blocked") this.block(res.reason, res.commit);
    if (res.kind === "stage") {
      // nothing is built while drained: the drain ends with a restart, and the commit is built after it
      if (this.drained) {
        if (!(await this.runsDone()) || this.stopped) return;
        this.say(`self-update: the tested update can no longer be installed (main moved to ${short(res.commit)}); restarting without it, and ${short(res.commit)} is built and tested after the restart`);
        return this.leave();
      }
      if (this.restartFor !== undefined) return this.block("restart_wait", res.commit);
      this.set({ waiting: true, commit: res.commit, text: this.text("building", res.commit) });
      this.lastLogged = `building|${res.commit}`;
      this.tracker.stage({ kind: "building", commit: res.commit });
      if (res.auto) this.say(`self-update: ${short(res.commit)} failed on what looked like a busy machine; the machine is calm, so it is built and tested again (automatic try)`);
      this.say(`self-update: building and testing ${short(res.commit)}${res.try > 1 ? ` (try ${res.try} of ${TEST_TRIES})` : ""}`);
      let out: Awaited<ReturnType<SelfUpdater["stage"]>>;
      this.staging = res.commit;
      try {
        out = await this.stage(res.commit, res.try, res.auto === true);
      } finally {
        this.staging = undefined;
      }
      if (this.stopped) return;
      if (!this.o.config().enabled) return this.set(undefined); // switched off while it built: no drain
      if (out === "postponed") {
        this.lastCheck = this.now(); // the wait can be longer than the check interval: the interval starts when it ends
        return this.block("slot_wait", res.commit);
      }
      if (out === "retry") this.block("retry_wait", res.commit);
      else if (out === "failed") {
        const saved = loadUpdateState(this.file).state;
        this.block(saved.failed?.load && laterDue(saved.later, res.commit, this.now()) !== "never" ? "later_wait" : "failed_before", res.commit);
        await this.reportDue(); // a new bug story is filed in the same round
      } else if (out === "ok") {
        if (!this.drained && this.waitsForCalm(res.commit)) return this.block("calm_wait", res.commit);
        if (!(await this.imageReady(res.commit))) return;
        if (!this.o.config().enabled) return this.set(undefined); // switched off while the run image was fetched: no drain
        this.waitForRuns(res.commit);
        this.startDrain(res.commit);
      }
      return;
    }
    if (res.kind === "ready") {
      if (!this.drained && this.waitsForCalm(res.commit)) return this.block("calm_wait", res.commit);
      if (res.tip && this.lastAhead !== `${res.commit}|${res.tip}`) {
        this.lastAhead = `${res.commit}|${res.tip}`;
        this.say(`self-update: main moved on to ${short(res.tip)}; the tested ${short(res.commit)} is installed first, and ${short(res.tip)} is built and tested after the restart`);
      }
      if (!(await this.imageReady(res.commit))) return;
      if (!this.o.config().enabled) return this.set(undefined); // switched off while the run image was fetched: no drain
      this.startDrain(res.commit);
      if (!(await this.runsDone())) {
        this.busySince = undefined;
        return this.waitForRuns(res.commit);
      }
      if (this.stopped) return;
      // checked again: the machine may have got busy while the runs finished
      if (this.waitsForCalm(res.commit)) return this.waitDrainedForCalm(res.commit);
      this.busySince = undefined;
      return this.install(res.commit, res.head, cfg.repo);
    }
    // nothing to install now: a drain that was announced has to end
    if (this.drained && (await this.runsDone())) this.leave();
  }

  /** Files the bug stories that are owed and due (see `reports` in the record). Never throws. */
  private async reportDue(): Promise<void> {
    const fileStory = this.o.fileStory;
    if (!fileStory) return;
    try {
      const { state, broken } = loadUpdateState(this.file);
      if (broken) return;
      // a failure that was recorded without an entry (by an older version)
      const probe: UpdateState = { reports: state.reports };
      addReport(probe, state.failed);
      if (probe.reports !== state.reports) updateState((s) => addReport(s, s.failed), this.file);
      const due = (loadUpdateState(this.file).state.reports ?? []).filter((r) => {
        const left = Date.parse(r.nextAt ?? "") - this.now();
        // a time that cannot be read, or is further ahead than any wait, is due now
        return !r.story && !(left > 0 && left <= MAX_STORY_WAIT_MS);
      });
      for (const r of due) {
        if (this.stopped || !this.o.config().enabled) return;
        const failed = { stage: "test" as const, commit: r.commit, tries: r.tries, at: r.at, ...(r.lines ? { lines: r.lines } : {}), ...(r.tests ? { tests: r.tests } : {}), ...(r.mixed ? { mixed: true } : {}) };
        let res: UpdateStoryResult;
        try {
          res = await fileStory({ failed });
        } catch {
          res = { ok: false, code: "failed" };
        }
        this.noteStory(r.commit, res);
      }
    } catch (e) {
      this.say(`self-update: the bug stories could not be handled (${this.safe(String((e as Error)?.message ?? e)).slice(0, 120)})`);
    }
  }

  /** Saves what became of one try to file a bug story, and logs it. */
  private noteStory(commit: string, res: UpdateStoryResult) {
    const base = this.o.checkEveryMs ?? CHECK_EVERY_MS;
    // not errors: a person switched something off, and it is looked at again soon
    const held = !res.ok && (res.code === "off" || res.code === "unreadable" || res.code === "muted");
    let wait = base;
    updateState((s) => {
      const r = s.reports?.find((x) => x.commit === commit);
      if (!r) return;
      if (res.ok) {
        r.story = { repo: res.repo, issue: res.issue, url: res.url, at: new Date(this.now()).toISOString() };
        delete r.errors;
        delete r.nextAt;
        return;
      }
      if (!held) {
        r.errors = (r.errors ?? 0) + 1;
        wait = Math.min(base * 2 ** (r.errors - 1), MAX_STORY_WAIT_MS);
      }
      r.nextAt = new Date(this.now() + wait).toISOString();
    }, this.file);
    const what = `the failed tests of ${short(commit)}`;
    if (res.ok) this.say(`self-update: bug story #${res.issue} ${res.made ? "filed" : "found"} for ${what} (${res.repo})`);
    else if (!held) this.say(`self-update: the bug story for ${what} could not be filed (${res.code}); it is tried again in ${spell(wait)}`);
    else if (!this.storyWaits.has(`${commit}|${res.code}`)) {
      this.storyWaits.add(`${commit}|${res.code}`);
      const why = res.code === "off" ? "bug stories are switched off" : res.code === "muted" ? "the finding is muted" : "the state file monitor-guard.json cannot be read";
      this.say(`self-update: the bug story for ${what} waits: ${why}`);
    }
  }

  /**
   * True when the run image of `commit`'s release is on this computer, or none is needed (#1463). It is made before the queue is
   * drained, so a failure leaves the running version in place and nothing waits for a pull or a build. After a failure the commit
   * is tried again when the retry wait has passed; it stays tested, so its tests do not run again. False also when stopped.
   */
  private async imageReady(commit: string): Promise<boolean> {
    const hook = this.o.runImage;
    if (!hook || !this.imageNeeded() || this.imageOk === commit) return true;
    const wait = this.o.retryWaitMs ?? RETRY_WAIT_MS;
    const f = this.imageFail;
    if (f?.commit === commit && this.now() - f.at < wait) return this.imageBlocked(commit);
    let r: RunImageFetch;
    try {
      await this.cleanStage();
      const added = await git(this.dir, ["worktree", "add", "--detach", this.stageDir(), commit]);
      r = added.ok ? await hook.fetch() : { ok: false, error: "the folder to read its release from could not be set up" };
    } catch (e) {
      r = { ok: false, error: String((e as Error)?.message ?? e) };
    } finally {
      try {
        await this.cleanStage();
      } catch {
        // the next staging removes what is left
      }
    }
    if (this.stopped) return false; // stop() does not kill docker: its result is ignored
    if (r.ok) {
      this.imageOk = commit;
      this.imageFail = undefined;
      this.say(`self-update: the run image ${r.image} of ${short(commit)} is ready (${r.built ? "built" : "already on this computer"})`);
      return true;
    }
    this.imageFail = { commit, at: this.now(), error: this.safe(r.error).slice(0, 300) };
    this.lastLogged = ""; // every failed try is logged, with its reason
    return this.imageBlocked(commit);
  }

  /** Does this install use run images of its own version (#1463)? A throw counts as no. */
  private imageNeeded(): boolean {
    try {
      return this.o.runImage?.needed() === true;
    } catch {
      return false;
    }
  }

  /** The update waits for its run image; a drain that was announced still ends once the runs are done. Always false. */
  private async imageBlocked(commit: string): Promise<false> {
    this.block("image_wait", commit);
    if (this.drained && (await this.runsDone()) && !this.stopped) this.leave();
    return false;
  }

  private startDrain(commit: string) {
    if (this.drained) return;
    this.drained = true;
    this.say(`self-update: ${short(commit)} is tested; no new runs start, and it is installed when the active runs are done`);
    this.o.drain();
  }

  /** True for a second try of a version that did not start, while the machine is not calm. */
  private waitsForCalm(commit: string): boolean {
    const f = loadUpdateState(this.file).state.failed;
    if (f?.commit !== commit || f.stage !== "start") return false;
    return !this.calmNow();
  }

  /** The load governor's rule (or `o.calm`); a throw counts as busy. */
  private calmNow(): boolean {
    try {
      return (this.o.calm ?? (() => calmLoad(loadPerCore())))();
    } catch {
      return false;
    }
  }

  /** Drained and no run active, but the machine is busy: after a while the drain is given up, so the Foundry does not stay idle. */
  private waitDrainedForCalm(commit: string) {
    this.block("calm_wait", commit);
    if (this.busySince?.commit !== commit) this.busySince = { commit, at: this.now() };
    else if (this.now() - this.busySince.at >= (this.o.calmWaitMs ?? CALM_WAIT_MS)) this.leave();
  }

  private waitForRuns(commit: string) {
    this.set({ waiting: true, commit, text: this.text("runs", commit) + this.stuckText });
    this.runsCommit = commit;
    const tested = loadUpdateState(this.file).state.tested;
    this.tracker.stage({ kind: "tested", commit, ...(tested?.commit === commit ? { since: tested.at } : {}) });
  }

  private stuckNow(): { runs: StuckRun[]; all: boolean } {
    try {
      const s = this.o.stuck?.();
      if (!s) return { runs: [], all: false };
      return this.o.interrupt ? s : { runs: s.runs, all: false };
    } catch {
      return { runs: [], all: false };
    }
  }

  /** The stuck runs go into the text of the waiting update, and into the log once per change. */
  private noteStuck(s: { runs: StuckRun[]; all: boolean }) {
    const what = (r: StuckRun) => `${r.runId} (${r.why === "area_lock" ? "waits for a code area" : "no activity for 30 minutes"})`;
    const shown = s.runs.slice(0, 5).map(what).join(", ") + (s.runs.length > 5 ? `, and ${s.runs.length - 5} more` : "");
    const key = s.runs.length ? `${s.runs.map((r) => r.runId).join("|")}|${s.all}` : "";
    this.stuckText = s.runs.length ? ` Stuck: ${shown}.${s.all ? " They are interrupted and resumed after the restart." : ""}` : "";
    if (key !== this.lastStuck) {
      this.lastStuck = key;
      if (key) this.say(`self-update: stuck runs: ${shown}`);
    }
    if (this.update?.waiting && this.runsCommit && this.update.commit === this.runsCommit) {
      this.update = { ...this.update, text: this.text("runs", this.runsCommit) + this.stuckText };
    }
  }

  /** True when no run is active. When every active run is stuck, they are interrupted first (they can be resumed after the restart). */
  private async runsDone(): Promise<boolean> {
    if (this.o.idle()) return true;
    const s = this.stuckNow();
    this.noteStuck(s);
    if (!s.all) return false;
    const ids = s.runs.map((r) => r.runId);
    if (!this.lastNotStopped) this.say(`self-update: every active run is stuck (${ids.join(", ")}); they are interrupted and can be resumed after the restart`);
    let ok = false;
    try {
      ok = (await this.o.interrupt?.(ids)) === true;
    } catch {
      ok = false;
    }
    if (!ok && !this.lastNotStopped) this.say("self-update: the stuck runs did not stop in time; the update waits");
    this.lastNotStopped = !ok;
    return ok && this.o.idle();
  }

  private set(u: UpdateView["update"]) {
    this.update = u;
    if (!u) {
      this.tracker.stage(undefined);
      this.lastLogged = "";
      this.runsCommit = undefined;
    }
  }

  private block(reason: UpdateReason, commit?: string) {
    this.runsCommit = undefined;
    const { state } = loadUpdateState(this.file);
    const text = this.text(reason, commit, state.failed);
    this.update = { waiting: ["not_main", "local_changes", "no_fast_forward", "failed_before", "building", "runs", "retry_wait", "slot_wait", "calm_wait", "needs_restart", "restart_wait", "no_good_release", "marked_bad", "later_wait", "later_calm", "image_wait"].includes(reason), ...(commit ? { commit } : {}), text };
    const key = `${reason}|${commit ?? ""}`;
    if (key !== this.lastLogged) this.say(`self-update: ${text}`);
    this.lastLogged = key;
    this.noteBlocked(reason, commit, state);
  }

  /** The blocked update for the status. Built field by field: the record's failure holds output lines and test names. */
  private noteBlocked(reason: UpdateReason, commit: string | undefined, state: UpdateState) {
    if (reason === "building" || reason === "runs") return;
    if (reason === "retry_wait") {
      const r = state.retry;
      const nextAt = new Date(this.now() + (r ? this.waitLeft(r.at) : 0)).toISOString();
      if (commit) this.tracker.stage({ kind: "retry", commit, tries: r?.tries ?? 1, of: TEST_TRIES, nextAt });
      return;
    }
    if (reason === "image_wait") {
      const f = this.imageFail;
      const nextAt = f ? new Date(f.at + (this.o.retryWaitMs ?? RETRY_WAIT_MS)).toISOString() : undefined;
      this.tracker.stage({ kind: "blocked", reason, ...(commit ? { commit } : {}), ...(nextAt ? { nextAt } : {}) });
      return;
    }
    const later = reason === "later_wait" || reason === "later_calm";
    const f = reason === "failed_before" || reason === "needs_repair" || later ? state.failed : undefined;
    const failed = f ? { commit: f.commit, stage: f.stage, ...(f.tries !== undefined ? { tries: f.tries } : {}), ...(f.back ? { back: f.back } : {}) } : undefined;
    const nextAt = later ? state.later?.nextAt : undefined;
    this.tracker.stage({ kind: "blocked", reason, ...(commit ? { commit } : {}), ...(nextAt ? { nextAt } : {}), ...(failed ? { failed } : {}) });
  }

  private startRetry(): boolean {
    return this.o.startRetry ?? process.env.FACTORY_START_RETRY === "1";
  }

  /** What a version that did not start says, with what an admin can do. */
  private startText(f: NonNullable<UpdateState["failed"]>): string {
    const twice = (f.startTries ?? 1) >= START_TRIES;
    const hint = this.startRetry() ? "" : " Stop and start the Foundry once, so that it can try a failed start again.";
    return `it did not start healthy${twice ? " twice" : ""} and the Foundry went back to ${f.back ? short(f.back) : "the previous version"}. The Foundry waits for a newer commit on main.${hint} "scf update retry" tries it again.`;
  }

  private text(reason: UpdateReason, commit?: string, failed?: UpdateState["failed"]): string {
    const sha = commit ? short(commit) : "";
    const repo = this.o.config().repo ?? "";
    switch (reason) {
      case "broken_state": return "Self-update is stopped: self-update.json in the data folder could not be read. Check the checkout (git status, git log), then delete the file.";
      case "needs_repair": {
        const f = failed ?? loadUpdateState(this.file).state.failed;
        return `Self-update is stopped: the update to ${f ? short(f.commit) : "a new version"} failed and the Foundry could not go back to ${f?.back ? short(f.back) : "the version before it"}. Repair the checkout by hand (git status, npm ci, npm run build), then delete self-update.json in the data folder.`;
      }
      case "not_git": return "Self-update does nothing: the Foundry does not run from a git checkout.";
      case "unsupervised": return "Self-update does nothing: stop and start the Foundry once, so that it can go back after a bad update.";
      case "wrong_repo": return `Self-update does nothing: the origin of the checkout is not ${repo}.`;
      case "unreachable": return "Self-update does nothing: main could not be read from GitHub.";
      case "not_main": return `An update is waiting (${sha}): the checkout is not on main.`;
      case "local_changes": return `An update is waiting (${sha}): the checkout has local changes.`;
      case "no_fast_forward": return `An update is waiting (${sha}): the checkout has commits that are not on main.`;
      case "building": return `An update is waiting (${sha}): it is being built and tested.`;
      case "runs": return `An update is waiting (${sha}): it is installed when the active runs are done.`;
      case "retry_wait": {
        const r = loadUpdateState(this.file).state.retry;
        const m = Math.max(1, Math.ceil((r ? this.waitLeft(r.at) : 0) / 60_000));
        const stage = r?.stage ?? "test";
        const next = stage === "test" ? "They run" : "It is tried";
        return `An update is waiting (${sha}): ${RETRY_TEXT[stage]} (try ${r?.tries ?? 1} of ${TEST_TRIES}). ${next} again in about ${m} minute${m === 1 ? "" : "s"}.`;
      }
      case "calm_wait": return `An update is waiting (${sha}): it did not start in time on a busy machine; it is installed again once the machine is calm.`;
      case "needs_restart": return `An update is waiting (${sha}): stop and start the Foundry once, so that it can try this update again.`;
      case "restart_wait": return `An update is waiting (${sha}): a restart at a safe moment waits; it is built and tested after that restart.`;
      case "no_good_release": return `An update is waiting (${sha}): this Foundry takes the stable channel, and no newer commit of main has run well on an early install yet.`;
      case "notes_unreadable": return `Self-update does nothing: the update notes of ${repo} could not be read.`;
      case "marked_bad": return `An update is waiting (${sha}): it was marked bad, so it is not installed; the Foundry waits for the next commit that ran well on an early install.`;
      case "image_wait": {
        const f = this.imageFail;
        const m = Math.max(1, Math.ceil((f ? Math.max(0, f.at + (this.o.retryWaitMs ?? RETRY_WAIT_MS) - this.now()) : 0) / 60_000));
        return `An update is waiting (${sha}): the run image of its version could not be fetched${f ? ` (${f.error})` : ""}. The running version stays; the Foundry tries again in about ${m} minute${m === 1 ? "" : "s"}.`;
      }
      case "slot_wait":
        return `An update is waiting (${sha}): its tests did not start, because ${this.postponed.cause} (waited ${spell(this.postponed.waitedMs)}). The Foundry tries again at a later check; this is not a failed try.`;
      case "failed_before": {
        const f = failed ?? loadUpdateState(this.file).state.failed;
        if (f?.stage === "start") return `An update is waiting (${sha}): ${this.startText(f)}`;
        return `An update is waiting (${sha}): ${this.failedWords(f)}. The Foundry waits for a newer commit on main.`;
      }
      case "later_wait":
      case "later_calm": {
        const s = loadUpdateState(this.file).state;
        const f = failed ?? s.failed;
        const words = f?.stage === "start" ? `it did not start in time and the Foundry went back to ${f.back ? short(f.back) : "the previous version"}` : this.failedWords(f);
        if (reason === "later_calm") return `An update is waiting (${sha}): ${words}. It looked like a busy machine; it is tried again once the machine is calm.`;
        const at = Date.parse(s.later?.nextAt ?? "");
        const left = Number.isNaN(at) ? 0 : Math.max(0, at - this.now());
        return `An update is waiting (${sha}): ${words}. It looked like a busy machine, so the Foundry tries it again by itself in ${aboutTime(left)}.`;
      }
    }
  }

  /** What a failed staging says, without the sentence about what the Foundry does next. */
  private failedWords(f: UpdateState["failed"]): string {
    let x = STAGE_TEXT[f?.stage ?? "install"];
    const tried = `(try ${f?.tries ?? TEST_TRIES} of ${TEST_TRIES})`;
    if (f?.setup) x = `${SETUP_TEXT} ${tried}`;
    else if ((f?.stage === "install" || f?.stage === "build") && (f.tries ?? 1) > 1) x = `${x} ${tried}`;
    else if (f?.stage === "test" && (f.tries ?? 1) > 1) {
      const t = f.tests ?? [];
      const shown = t.slice(0, 3).join(", ") + (t.length > 3 ? `, and ${t.length - 3} more` : "");
      // after a try that failed before the tests, the tests did not fail every time
      x = f.mixed ? `${x} ${tried}${t.length ? `; failing tests: ${shown}` : ""}` : `its tests failed ${f.tries} times${t.length ? ` (${shown})` : ""}`;
    }
    return x;
  }

  /**
   * The failed mark of `c` in the check. Undefined: it is not final, or an automatic retry is not due, so the check goes on.
   * Final: "failed_before"; a load-like failure with a usable schedule waits ("later_wait"), or waits for a calm machine
   * ("later_calm"); when due and calm, a `stage` result flagged `auto`. Nothing is written: `stage()` admits the retry.
   * `main`: the observed tip of main, or undefined before the fetch (then nothing is admitted, and a schedule lets the check go on).
   */
  private failedCheck(state: UpdateState, c: string, main: string | undefined): Check | undefined {
    const failed: Check = { kind: "blocked", reason: "failed_before", commit: c };
    // an admitted automatic try that has not finished (the process stopped or the slots were full): the gates apply again to it
    if (state.later?.commit === c && state.later.trying) {
      if (main === undefined) return undefined;
      if (state.retry?.commit === c && this.waitLeft(state.retry.at) > 0) return undefined; // the wait between two tries comes first
      if (c !== main || laterExpired(state.later, this.now()) || (state.failed?.stage === "start" && !this.startRetry())) return failed;
      if (!this.calmNow()) return { kind: "blocked", reason: "later_calm", commit: c };
      return { kind: "stage", commit: c, try: state.retry?.commit === c ? state.retry.tries + 1 : 1, auto: true };
    }
    const f = state.failed;
    if (f?.commit !== c) return undefined;
    const start = f.stage === "start";
    if (start && f.backOk !== false && (f.startTries ?? 1) < START_TRIES && this.startRetry()) return undefined; // a first failed start
    if (!f.load || f.backOk === false || state.later?.commit !== c || (start && !this.startRetry())) return failed;
    if (main === undefined) return undefined;
    if (c !== main) return failed;
    const due = laterDue(state.later, c, this.now());
    if (due === "never") return failed;
    if (due === "wait") return { kind: "blocked", reason: "later_wait", commit: c };
    if (!this.calmNow()) return { kind: "blocked", reason: "later_calm", commit: c };
    return { kind: "stage", commit: c, try: 1, auto: true };
  }

  /** The whole check, in order. Nothing is fetched before the checkout is known to be on main, clean and at the right origin.
   *  A tested commit that the fetched main still contains is ready, even when main has moved on. */
  private async check(repo: string): Promise<Check> {
    this.seen = undefined;
    const { state, broken } = loadUpdateState(this.file);
    const blocked = (reason: UpdateReason, commit?: string): Check => ({ kind: "blocked", reason, ...(commit ? { commit } : {}) });
    if (broken) return blocked("broken_state");
    if (state.failed?.backOk === false) return blocked("needs_repair");
    if (!this.version) return blocked("not_git");
    if (!(this.o.guarded ?? process.env.FACTORY_START_GUARD === "1")) return blocked("unsupervised");
    const origin = await git(this.dir, ["remote", "get-url", "origin"]);
    const name = origin.ok ? (this.o.originRepo ?? ((u: string) => tryParseRepoUrl(u)?.github))(origin.out) : undefined;
    if (!name || githubKey(name) !== githubKey(repo)) return blocked("wrong_repo");

    const stable = (await this.channel({ ...this.o.config(), repo })) === "stable";
    const ls = await git(this.dir, ["ls-remote", "origin", "refs/heads/main"]);
    const tip = /^([0-9a-f]{40})\s+refs\/heads\/main$/m.exec(ls.out)?.[1];
    if (!ls.ok || !tip) {
      this.say(`self-update: main could not be read (${this.safe(ls.out).slice(0, 200) || "no answer"})`);
      return blocked("unreachable");
    }
    const head = await headOf(this.dir);
    if (!head) return blocked("not_git");
    this.seen = { main: tip, head };
    if (tip === head) return { kind: "none" };
    if ((await branchOf(this.dir)) !== "main") return blocked("not_main", tip);
    if (!(await isClean(this.dir))) return blocked("local_changes", tip);
    // a retry from the CLI waits for a supervisor that guards the second start: an older one would not go back
    const unguarded = (c: string) => state.needsSupervisor === c && !this.startRetry();
    // a first failed start (with a good go-back) does not block the commit; a load-like failure with a schedule is decided after the fetch
    // on `stable` the tip is not what is installed: these are asked about the commit that is picked below
    if (!stable && unguarded(tip)) return blocked("needs_restart", tip);
    if (!stable) {
      const early = this.failedCheck(state, tip, undefined);
      if (early) return early;
    }

    const fetched = await git(this.dir, ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    const got = fetched.ok ? await git(this.dir, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"]) : undefined;
    if (!got?.ok || !/^[0-9a-f]{40}$/.test(got.out)) {
      this.say(`self-update: main could not be fetched (${this.safe(fetched.out).slice(0, 200)})`);
      this.seen = undefined;
      return blocked("unreachable");
    }
    let commit = got.out; // what was fetched is what is tested and installed (main may have moved since ls-remote)
    this.seen = { main: commit, head };
    if (commit === head) return { kind: "none" };
    if (!stable && unguarded(commit)) return blocked("needs_restart", commit);
    if (!stable) {
      const failed = this.failedCheck(state, commit, commit);
      if (failed) return failed;
    }
    if (!(await git(this.dir, ["merge-base", "--is-ancestor", head, commit])).ok) return blocked("no_fast_forward", commit);
    // main moved on past a tested commit that it still contains: that one is installed first
    let t = state.tested?.commit;
    if (stable) {
      const main = commit;
      const picked = await this.pickStable(repo, head, commit, t);
      if ("reason" in picked) return blocked(picked.reason, picked.commit);
      commit = picked.commit;
      t = picked.tested;
      if (unguarded(commit)) return blocked("needs_restart", commit);
      const failed = this.failedCheck(state, commit, main);
      if (failed) return failed;
    }
    if (t && t !== commit && t !== head && state.failed?.commit !== t
      && (await git(this.dir, ["merge-base", "--is-ancestor", head, t])).ok
      && (await git(this.dir, ["merge-base", "--is-ancestor", t, commit])).ok) return { kind: "ready", commit: t, head, tip: commit };
    if (state.retry?.commit === commit && this.waitLeft(state.retry.at) > 0) return blocked("retry_wait", commit);
    return state.tested?.commit === commit ? { kind: "ready", commit, head } : { kind: "stage", commit, try: state.retry?.commit === commit ? state.retry.tries + 1 : 1 };
  }

  /**
   * What a `stable` install takes of `head..tip`: the newest commit with a verified good note and no bad note. `tested` is returned
   * only when the saved tested commit passes the same check.
   */
  private async pickStable(repo: string, head: string, tip: string, tested?: string): Promise<{ commit: string; tested?: string } | { reason: UpdateReason; commit: string }> {
    // no count limit: a good commit may be far behind the tip
    const list = await git(this.dir, ["rev-list", "--topo-order", "--ancestry-path", `${head}..${tip}`]);
    if (!list.ok) return { reason: "unreachable", commit: tip };
    let names: string[];
    try {
      names = await this.channelGh.noteNames(repo);
    } catch (e) {
      this.say(`self-update: the update notes could not be read (${this.safe(String((e as Error)?.message ?? e)).slice(0, 200)})`);
      return { reason: "notes_unreadable", commit: tip };
    }
    const ahead = list.out.split("\n").filter(Boolean);
    const good = candidates(ahead, names);
    const commit = await this.notes.first(repo, good);
    if (!commit) {
      return tested && ahead.includes(tested) && isMarkedBad(names, tested) ? { reason: "marked_bad", commit: tested } : { reason: "no_good_release", commit: tip };
    }
    const usable = tested && good.includes(tested) && (await this.notes.first(repo, [tested])) === tested;
    return { commit, ...(usable ? { tested } : {}) };
  }

  /** On `stable`, right before the install: the notes are read and the good note is verified once more. */
  private async noLongerGood(commit: string, repo: string): Promise<UpdateReason | undefined> {
    if ((await this.channel(this.o.config())) !== "stable") return undefined;
    let names: string[];
    try {
      names = await this.channelGh.noteNames(repo);
    } catch {
      return "notes_unreadable";
    }
    if (isMarkedBad(names, commit)) return "marked_bad";
    if (!candidates([commit], names).length || !(await this.notes.verify(repo, commit)).ok) return "no_good_release";
    return undefined;
  }

  private safe(text: string): string {
    try {
      return cleanLine((this.o.redact ?? redactText)(text));
    } catch {
      return "the output is not shown";
    }
  }

  /** The last 5 non-empty lines of a step's output, redacted first. */
  private lines(output: string): string[] {
    try {
      const text = (this.o.redact ?? redactText)(output);
      return text.split("\n").map((l) => l.trim()).filter(Boolean).slice(-5).map((l) => cleanLine(l).slice(0, 300));
    } catch {
      return ["the output is not shown"];
    }
  }

  /** The names of the failing tests: redacted first, then parsed and cleaned. A name that is too long is dropped, never cut. */
  private names(output: string): string[] {
    try {
      const found = failingTests((this.o.redact ?? redactText)(output)).map((n) => cleanLine(n)).filter((n) => n && n.length <= 300);
      return [...new Set(found)].slice(0, 20);
    } catch {
      return [];
    }
  }

  private stageDir(): string {
    return join(dirname(this.file), SELF_UPDATE_STAGE);
  }

  private async cleanStage() {
    const dir = this.stageDir();
    // a leftover may be locked; only the stage worktree is unlocked, never a lock file of the main checkout
    await git(this.dir, ["worktree", "unlock", dir]);
    await git(this.dir, ["worktree", "remove", "--force", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    await git(this.dir, ["worktree", "prune"]);
  }

  /**
   * Builds and tests `commit` in a separate worktree, as try `n`. "ok": it passed and `tested` is written. "retry": a step failed and
   * `retry` is written. "failed": the last try failed and `failed` is written. "postponed": no test slot could be taken, so the tests
   * did not start and no result is written (try `n` is still to come). "stopped": `stop()` cut it off (no restart waits for it); the
   * try is not counted.
   */
  private async stage(commit: string, n: number, auto = false): Promise<"ok" | "failed" | "retry" | "postponed" | "stopped"> {
    try {
      updateState((s) => {
        s.tested = undefined;
        // the one write that admits an automatic retry: before it, a restart leaves the record (and the calm check) as it was
        // The failed mark stays until the try passes: a restart then finds the record still failed and checks the gates again.
        if (auto && s.later?.commit === commit && !s.later.trying) {
          s.later = { ...s.later, rounds: s.later.rounds + 1, trying: true, nextAt: undefined };
        }
        if (s.retry?.commit !== commit) s.retry = undefined;
        if (s.later && s.later.commit !== commit) s.later = undefined;
      }, this.file);
      const fail = (step: RetryStage, output: string, outOfTime?: number, alone?: string[]): "failed" | "retry" => {
        const stage: FailStage = step === "setup" ? "install" : step;
        // A step stopped at its time limit: say so, the last lines of its output alone look like passing tests.
        const lines = step === "setup" ? ["the worktree could not be set up", ...this.lines(output).slice(-4)]
          : outOfTime ? [`the ${step} step ran out of time after ${spell(outOfTime)}`, ...this.lines(output).slice(-2)] : this.lines(output);
        // after a run alone, the tests that failed again there are the ones to name
        const tests = alone?.length ? alone.slice(0, 20) : step === "test" ? this.names(output) : [];
        const names = tests.length ? ` — ${alone?.length ? "failed again alone" : "failing tests"}: ${tests.join(", ")}` : "";
        const again = n < TEST_TRIES;
        updateState((s) => {
          const earlier = s.retry?.commit === commit && s.retry.mixed === true;
          // what every try ended in; unknown when earlier tries were counted by an older version
          const before = s.retry?.commit === commit ? s.retry : undefined;
          const outcome: TryOutcome = { stage: step, ...(tests.length ? { tests: [...tests].sort(compareCodeUnits) } : {}), ...(outOfTime ? { timedOut: true as const } : {}) };
          const history = before ? (before.history ? [...before.history, outcome] : undefined) : n === 1 ? [outcome] : undefined;
          if (again) {
            s.retry = { commit, tries: n, at: new Date(this.now()).toISOString(), stage: step, ...(step !== "test" || earlier ? { mixed: true } : {}), ...(history ? { history } : {}) };
          } else {
            const load = history !== undefined && looksLikeLoad(history);
            s.later = scheduleLater(s.later, commit, load, this.now());
            s.failed = {
              commit, stage, tries: n, ...(tests.length ? { tests } : {}), ...(step === "setup" ? { setup: true } : {}),
              ...(step === "test" && earlier ? { mixed: true } : {}), ...(load ? { load: true as const } : {}), lines, at: new Date().toISOString(),
            };
            s.retry = undefined;
            if (this.o.fileStory) addReport(s, s.failed);
          }
        }, this.file);
        this.say(`self-update: ${short(commit)} failed at ${STEP_LABEL[step]} (try ${n} of ${TEST_TRIES}): ${lines.join(" | ")}${names}`);
        return again ? "retry" : "failed";
      };
      try {
        await this.cleanStage(); // a leftover of an earlier try, or of a server that was stopped while it built
      } catch (e) {
        if (this.stopped) return "stopped";
        return fail("setup", String((e as Error)?.message ?? e));
      }
      const added = await git(this.dir, ["worktree", "add", "--detach", this.stageDir(), commit]);
      if (this.stopped) return "stopped"; // stop() does not kill git: a failure that comes after it does not count
      if (!added.ok) return fail("setup", added.out);
      const known = await this.known(commit); // before the install: a fresh clone, as the release check sees it
      if (this.stopped) return "stopped";
      for (const name of ["install", "build", "test"] as const) {
        const step = this.steps.find((s) => s.name === name);
        if (!step) continue;
        if (name === "test") {
          const before = this.testedBefore(step, known);
          if ("by" in before) {
            this.say(`self-update: ${short(commit)} is not tested again: the release check passed these tests on this code (${before.by})`);
            continue;
          }
          // no record of the release check: GitHub's checks on this code, or a short check, instead of the whole suite here (`self_update.tests`)
          const mode = this.o.config().tests ?? "full";
          if (mode !== "full") {
            const proof = mode === "github" ? await this.channelGh.checksPassed(this.o.config().repo ?? "", commit) : undefined;
            if (this.stopped) return "stopped";
            if (proof?.ok) {
              this.say(`self-update: ${short(commit)} is not tested again: GitHub ran the tests on this code (${this.safe(proof.by).slice(0, 200)})`);
              continue;
            }
            const why = proof ? proof.why : "self_update.tests is smoke";
            const smoke = smokeStep(step, this.stageDir());
            this.say(`self-update: ${short(commit)} runs a short check instead of the full tests: ${this.safe(`${before.why}; ${why}`).slice(0, 300)}${smoke ? "" : "; the build is the only check"}`);
            if (!smoke) continue;
            const s = await runStep(smoke, this.stageDir(), {});
            if (s.killed || this.stopped) return "stopped";
            if (s.ok) continue;
            return fail("test", s.output, s.timedOut ? (smoke.timeoutMs ?? 10 * 60_000) : undefined);
          }
          this.say(`self-update: ${short(commit)} runs its tests: ${this.safe(before.why).slice(0, 300)}`);
        }
        // the tests wait for a test slot, like the tests of stories; the tool is the running version's
        // the tests also write their JSON report, so that every failing test is known for the run alone
        const reporting = name === "test" ? this.reporting(step) : step;
        const slotted = name === "test" && this.o.slot !== false;
        const run = slotted ? this.slotted(reporting, this.testSlots()) : reporting;
        const r = await runStep(run, this.stageDir(), name === "test" ? { onOutput: this.progress(this.stageDir()) } : {});
        if (r.killed || this.stopped) return "stopped";
        if (slotted) {
          if (slotPostponed(r)) return this.postpone(commit, r.output, r.waitedMs ?? 0);
          const waited = r.waitedMs ?? 0;
          if (r.started) this.say(`self-update: ${waited < 1000 ? "got a test slot at once" : `waited ${spell(waited)} for a test slot`}`);
        }
        if (r.ok) continue;
        // the watchdog may have run the tests twice: only the last attempt says what failed
        const output = name === "test" ? lastAttempt(r.output) : r.output;
        let again: string[] | undefined;
        if (name === "test" && !r.timedOut && !hung(r.output)) {
          const alone = await this.alone(step, commit, output);
          if (alone.outcome === "stopped" || this.stopped) return "stopped";
          if (alone.outcome === "passed") continue;
          if (alone.outcome === "failed") again = alone.tests;
        }
        return fail(name, output, r.timedOut ? (run.timeoutMs ?? 10 * 60_000) : undefined, again);
      }
      updateState((s) => {
        s.tested = { commit, at: new Date().toISOString() };
        // a passed automatic try clears the failed mark (also a start failure, which a retry may install), and its schedule
        s.failed = auto ? undefined : startFailureOf(s, commit);
        // the schedule stays until the install is confirmed; only the mark of an unfinished try goes
        if (s.later?.commit === commit) s.later = { commit, since: s.later.since, rounds: s.later.rounds };
        s.retry = undefined;
      }, this.file);
      return "ok";
    } finally {
      try {
        rmSync(this.reportDir(), { recursive: true, force: true });
        await this.cleanStage();
      } catch {
        // the next staging removes what is left
      }
    }
  }

  private testSlots(): number {
    try {
      return this.o.testSlots?.() ?? 2;
    } catch {
      return 2;
    }
  }

  /** The tests did not start for want of a slot: keeps why for the text, logs it and writes nothing to the record. */
  private postpone(commit: string, output: string, waitedMs: number): "postponed" {
    const unusable = output.split("\n").some((l) => l.startsWith("test-slot:") && l.includes("cannot be used"));
    const cause = unusable ? "the test slots folder cannot be used" : "no test slot came free";
    this.postponed = { cause, waitedMs };
    this.say(`self-update: the tests of ${short(commit)} are postponed after waiting ${spell(waitedMs)} for a test slot: ${this.lines(output).at(-1) ?? cause}; this is not a failed try`);
    return "postponed";
  }

  /** Where the test step and the runs alone leave their reports; outside the stage folder. */
  private reportDir(): string {
    return join(dirname(this.file), "self-update-tests");
  }

  /** The test step with a fresh report folder and the marker that says which reports are of this run. */
  private reporting(step: UpdateStep): UpdateStep {
    try {
      rmSync(this.reportDir(), { recursive: true, force: true });
      mkdirSync(this.reportDir(), { recursive: true });
      writeFileSync(join(this.reportDir(), "marker"), "");
      return { ...step, env: { ...step.env, FACTORY_TEST_REPORT_DIR: this.reportDir() } };
    } catch {
      return step; // the tests run as before; nothing is run again alone
    }
  }

  private slotted(step: UpdateStep, slots: number): UpdateStep {
    return slotStep(step, {
      tool: join(this.dir, "tools", "test-slot"), envTool: join(this.dir, "tools", "test-env"), slotsDir: join(dirname(this.file), "test-slots"), waitDir: join(dirname(this.file), "test-slot-waits"),
      slots, waitSec: SELF_UPDATE_SLOT_WAIT_SEC, ...(this.o.slot || {}),
    });
  }

  /** Runs the failing test files of a failed test step again on their own, with no other suite next to them (see self-update-rerun.ts). */
  private async alone(step: UpdateStep, commit: string, output: string): Promise<Rerun> {
    const result = await rerunAlone({
      output, cwd: this.stageDir(), runDir: this.reportDir(), cmd: updaterCmds(step)[0], data: dirname(this.file), commit,
      stopped: () => this.stopped, redact: this.o.redact ?? redactText, now: () => this.now(),
      run: async (command, reports) => {
        const own: UpdateStep = { name: "test", cmd: "sh", args: ["-c", command], env: { ...step.env, FACTORY_TEST_REPORT_DIR: reports }, timeoutMs: ALONE_LIMIT_MS };
        if (this.o.slot === false) return runStep(own, this.stageDir());
        const slots = Math.max(this.o.allTestSlots?.() ?? 0, this.testSlots());
        const run = this.slotted({ ...own, env: { ...own.env, FACTORY_TEST_SLOT_ALL: "1" } }, slots);
        const r = await runStep(run, this.stageDir());
        return { ...r, noSlot: slotPostponed(r) };
      },
    });
    if (result.outcome === "stopped") return result;
    if (result.outcome === "skipped") {
      this.say(`self-update: ${short(commit)}: the failing tests are not run again alone: ${this.safe(result.why).slice(0, 300)}`);
      return result;
    }
    const passed = result.outcome === "passed";
    if (passed) {
      updateState((s) => { s.underLoad = { commit, at: new Date(this.now()).toISOString(), tests: result.tests }; }, this.file);
      this.say(`self-update: ${short(commit)}: failed in the full run and passed alone (load-sensitive), so the tests count as passed: ${result.tests.join(", ")}`);
    } else if (result.marked.length) {
      this.say(`self-update: ${short(commit)}: failed in the full run and passed alone (load-sensitive): ${result.marked.join(", ")}; the tests still count as failed`);
    }
    if (result.marked.length) {
      const entry = loadSensitiveRetry({ commit, files: result.marked, at: new Date(this.now()).toISOString() }, passed);
      recordRepair(entry, { file: join(dirname(this.file), "monitor-repairs.jsonl") });
    }
    return result;
  }

  /** Watches the test step's output and puts the count of finished test files into the status. Never throws. */
  private progress(dir: string): (piece: string) => void {
    const total = countTestFiles(dir);
    const parser = testProgress();
    return (piece) => {
      parser.push(piece);
      const done = parser.done();
      this.tracker.tests(done ? { done, ...(total !== undefined ? { total } : {}) } : undefined);
    };
  }

  /** What the skip check needs, read before the install: the tree of `commit`, the test command the release check detects in a
   *  fresh clone of it, and the configured test commands. Any failure gives a doubt, never a part of the facts. Never throws. */
  private async known(commit: string): Promise<Known> {
    let doubt = "the repository's .claude-factory/config.yaml could not be read";
    try {
      const dir = this.stageDir();
      const pin = loadRepoVars(dir).test_cmd;
      doubt = "the configured test commands could not be read";
      const configured = this.o.projectTestCmds?.() ?? [];
      const project = [...new Set([...(pin && pin !== "auto" ? [pin] : []), ...configured])];
      doubt = "no test command is known for this code";
      const cmd = await (this.o.testCmd ?? ((cwd: string) => detectTestCmd(cwd, join(this.dir, "tools", "detect-commands"))))(dir);
      if (!cmd) return { doubt };
      doubt = "the tree of this commit is not known";
      const tree = await git(this.dir, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`]);
      return tree.ok ? { tree: tree.out, cmds: [cmd, ...project], project } : { doubt };
    } catch {
      return { doubt };
    }
  }

  /** "by": the release check passed the full tests on exactly this code. Else why the tests run. Not async on purpose: nothing is
   *  awaited between the build and the tests, so a stop cannot slip in. Every doubt, and every error, gives a "why". */
  private testedBefore(step: UpdateStep, k: Known): { by: string } | { why: string } {
    try {
      if ("doubt" in k) return { why: k.doubt };
      const cmds = [...new Set([...updaterCmds(step), ...k.cmds])];
      return releaseRecord(join(dirname(this.file), TESTED_DIR), k.tree, step, cmds, k.project);
    } catch {
      return { why: "the record could not be read" };
    }
  }

  /** Ends a drain without an update (nothing to install, or only a commit that is not tested yet): the server restarts so that its
   *  watchers start again. */
  private leave() {
    if (this.stopped) return; // a stopped updater restarts nothing
    this.say("self-update: nothing to install; restarting to start the watchers again");
    this.tracker.stage({ kind: "restarting" });
    this.o.beforeExit();
    (this.o.exit ?? process.exit)(RESTART_CODE);
  }

  /** The reason when something the check relied on is no longer true: setting, origin, branch, changes, HEAD, the commit itself. */
  private async changed(commit: string, head: string, repo: string): Promise<UpdateReason | undefined> {
    // first: it asks GitHub, and the checks of the checkout below must be the last before the journal
    const refused = await this.noLongerGood(commit, repo);
    if (refused) return refused;
    const cfg = this.o.config();
    if (!cfg.enabled || cfg.repo !== repo) return "wrong_repo";
    const origin = await git(this.dir, ["remote", "get-url", "origin"]);
    const name = origin.ok ? (this.o.originRepo ?? ((u: string) => tryParseRepoUrl(u)?.github))(origin.out) : undefined;
    if (!name || githubKey(name) !== githubKey(repo)) return "wrong_repo";
    if ((await branchOf(this.dir)) !== "main") return "not_main";
    if (!(await isClean(this.dir))) return "local_changes";
    if ((await headOf(this.dir)) !== head) return "no_fast_forward";
    if (loadUpdateState(this.file).state.tested?.commit !== commit) return "no_fast_forward";
    return undefined;
  }

  /** Puts the tested commit in place, journals it, and restarts. The checkout is on main, clean and can fast-forward. */
  private async install(commit: string, from: string, repo: string): Promise<void> {
    this.setWorking(true);
    try {
      // The check was a while ago (git calls, the idle test): everything it relied on must still hold, right before the journal.
      const changed = await this.changed(commit, from, repo);
      if (changed) return this.block(changed, commit);
      if (this.stopped) return;
      // The version this update replaces keeps its run image, so that a way back to it still has one (#1463). It is saved before the
      // journal: when it cannot be saved (a full disk), nothing is switched, and the update is tried again after the retry wait.
      const replaced = readPackageVersion(this.dir);
      if (replaced && this.imageNeeded() && !writeKeptVersion(dirname(this.file), replaced)) {
        this.imageOk = undefined;
        this.imageFail = { commit, at: this.now(), error: "the version it replaces could not be recorded for its run image" };
        this.lastLogged = "";
        return this.block("image_wait", commit);
      }
      if (!updateState((s) => { s.pending = { from, to: commit, phase: "apply" }; }, this.file)) return;
      this.tracker.stage({ kind: "restarting", commit });
      const pending = { from, to: commit, phase: "apply" as const };
      const back = async (lines?: string[]) => {
        await rollBack({ why: "apply", pending, log: (m) => this.say(`self-update: ${m}`), lines, dir: this.dir, file: this.file, steps: this.steps, stepRetryWaitMs: this.o.stepRetryWaitMs, stopped: () => this.stopped, redact: this.o.redact ?? redactText });
        this.leave();
      };
      const merged = await mergeInPlace({ dir: this.dir, from, commit, log: (m) => this.say(`self-update: ${m}`), stopped: () => this.stopped, waitMs: this.o.stepRetryWaitMs });
      if (this.stopped) return; // cut off: the supervisor finishes going back at the next start
      if (!merged.ok) {
        if (merged.moved) return back(["the checkout changed"]);
        const detail = this.safe(gitErrorLine(merged.output, this.o.redact ?? redactText)).slice(0, 300);
        this.say(`self-update: the merge of ${short(commit)} failed: ${detail}`);
        return back([detail]);
      }
      const differs = !(await git(this.dir, ["diff", "--quiet", from, commit, "--", "package.json", "package-lock.json"])).ok;
      for (const name of differs ? (["install", "build"] as const) : (["build"] as const)) {
        const step = this.steps.find((s) => s.name === name);
        if (!step) continue;
        const r = await runWithTries(() => runStep(step, this.dir), { what: `the ${name} of ${short(commit)}`, log: (m) => this.say(`self-update: ${m}`), stopped: () => this.stopped, waitMs: this.o.stepRetryWaitMs });
        if (r.killed || this.stopped) return; // cut off: the supervisor finishes going back at the next start
        if (!r.ok) return back(this.lines(r.output));
      }
      if ((await headOf(this.dir)) !== commit) return back();
      const stamp = buildStamp(join(this.dir, "dist"));
      updateState((s) => { s.pending = { from, to: commit, phase: "installed", stamp }; }, this.file);
      const also = this.restartFor === undefined ? "" : ` — this is also the restart for health (${this.restartFor})`;
      this.say(`self-update: installed ${short(commit)}; restarting${also}`);
    } finally {
      this.setWorking(false);
    }
    if (this.stopped) return;
    if (this.o.restart) return this.o.restart();
    this.o.beforeExit();
    (this.o.exit ?? process.exit)(RESTART_CODE);
  }
}
