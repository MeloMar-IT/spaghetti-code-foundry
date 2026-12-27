import type { WatcherConfig } from "./config.js";
import { isPlaceWaiting } from "./containers/heavy-steps.js";
import { waitingRestart } from "./drain-limit.js";
import { stepIs } from "./next-step.js";
import type { RunSummary } from "./engine/state.js";
import type { RestartPause, Scheduler } from "./queue/scheduler.js";
import type { RestartState } from "./server/next.js";
import type { ApiContext } from "./server/server.js";
import { RESTART_CODE } from "./supervise.js";

/**
 * Steps of the built-in flows that must not be cut: cutting one can leave a branch or a release half-done. A wait for the
 * merge turn (`wait_develop`, `wait_back`) is not one: a restart cuts it, and the run waits again after the restart.
 */
export const UNCUTTABLE_STEPS: readonly string[] = ["push", "push_feature", "merge_develop", "push_develop", "merge_main", "push_main", "merge_back", "push_back", "release_pr", "publish", "sonar_deliver_merge", "sonar_deliver_push", "version_raise", "version_push"];

/** How long a restart at a safe moment waits for the self-updater (`hold`). The tests of an update take 19 to 31 minutes. */
export const UPDATE_HOLD_MS = 45 * 60_000;

/** True for a step that must not be cut (also with a `group/` prefix). */
export function mustNotCut(stepId: string | null | undefined): boolean {
  return !!stepId && stepIs(stepId, UNCUTTABLE_STEPS);
}

export type StepScheduler = Pick<Scheduler, "queue" | "currentStep" | "interrupt" | "retryResumes">;

/**
 * Active runs in a step that must not be cut, with the step. A run that only waits for a place for heavy steps before its
 * step (a step with a GitHub token) is not held: the step is not started yet, so nothing is merged or pushed.
 */
export function uncuttableRuns(s: Pick<Scheduler, "queue" | "currentStep">): { runId: string; step: string }[] {
  return s.queue().active.flatMap(({ runId }) => {
    const step = s.currentStep(runId);
    return step && mustNotCut(step) && !isPlaceWaiting(runId) ? [{ runId, step }] : [];
  });
}

/** True when a restart may exit or install: no run is active, nothing queued would be lost, and every resume is saved. */
export function restartIdle(s: Pick<Scheduler, "queue" | "draining" | "retryResumes">): boolean {
  const q = s.queue();
  // retryResumes() comes last: it tries to save only when the rest is already true
  return q.active.length === 0 && (s.draining || q.pending.length === 0) && s.retryResumes();
}

/** True when an enabled watcher resumes this interrupted run by itself: only the issue runs of a watcher are. */
export function watcherResumes(source: string | undefined, watchers: readonly Pick<WatcherConfig, "id" | "enabled">[]): boolean {
  const id = /^watcher (\S+) issue #\d+$/.exec(source ?? "")?.[1];
  return id !== undefined && watchers.some((w) => w.id === id && w.enabled);
}

/** True when a hotfix run closed its own issue after it pushed main: no watcher looks at a closed issue any more. */
export function closedOwnIssue(run: Pick<RunSummary, "history"> | undefined): boolean {
  return !!run?.history?.some((h) => stepIs(h.id, ["push_main"]) && h.ok && /^closed #\d+$/m.test(h.output ?? ""));
}

/**
 * The pause of a waiting restart (#1588): active only under the supervisor, which starts the server again. A run that no
 * enabled watcher resumes gets a saved resume job. `ctx` is read at each question.
 */
export function restartPauseFor(
  ctx: Pick<ApiContext, "config"> & { restart?: RestartState; opts?: { watchers?: boolean } },
  o?: { supervised?: () => boolean },
): RestartPause {
  const supervised = o?.supervised ??(() => process.env.FACTORY_SUPERVISED === "1");
  return {
    active: () => ctx.restart !== undefined && supervised(),
    resume: (job, run) => closedOwnIssue(run) || !(ctx.opts?.watchers !== false && watcherResumes(job.source, ctx.config().watchers)),
  };
}

/**
 * The idle rule of the other restarts (new build, data folder, settings, new supervisor). While a restart at a safe moment waits
 * they are never idle: it ends in its own exit or in the self-updater's, and another exit could cut a build or its tests, or come
 * before a tested update is installed. `healthWaits` is asked first, because `queueIdle` can try to save resumes.
 */
export function otherRestartIdle(queueIdle: () => boolean, busy: () => boolean, healthWaits: () => boolean): () => boolean {
  return () => !healthWaits() && queueIdle() && !busy();
}

export interface SafeRestartOptions {
  scheduler: StepScheduler;
  /** Sets the restart state and stops new work from starting. */
  drain: () => void;
  /** Something else must not be cut (the self-updater installs): wait. */
  busy?: () => boolean;
  /** A side-by-side start is open: wait. These checks count for nothing. */
  blocked?: () => boolean;
  /** No restart is taken at all: nothing is drained, and the server goes on working. */
  refused?: () => boolean;
  /** Another restart exits by itself once no run is active (a self-update installs first). */
  handOff?: () => boolean;
  /** How many checks the other restart gets before this one exits itself (default 60). */
  handOffChecks?: number;
  /** What the restart waits for, in words, before it stops any run (the self-updater builds and tests). Only for `holdMs`. */
  hold?: () => string | undefined;
  /** The longest wait for `hold` (default 45 minutes). After it, `hold` is ignored. */
  holdMs?: number;
  /** Called once, when the restart is asked for. */
  onRequest?: (reason: string) => void;
  now?: () => number;
  /** True for the source of a run that a watcher resumes. All other interrupted runs get a saved resume job. */
  watcherResumes?: (source: string | undefined) => boolean;
  beforeExit: () => void;
  log: (m: string) => void;
  supervised?: () => boolean;
  exit?: (code: number) => void;
  everyMs?: number;
}

/**
 * A restart at a safe moment: no new work starts, and it waits only while a run is in a step that must not be cut. Then the
 * other runs are interrupted (they are resumed after the restart) and the server exits for its supervisor.
 */
export class SafeRestart {
  private state?: { since: string; reason: string };
  private timer?: NodeJS.Timeout;
  private checking = false;
  /** Checks the other restart has had so far. Busy checks do not count, and a busy period does not reset it. */
  private handedOff = 0;
  /** What was logged last, so a line comes only when something changes. */
  private told = "";
  /** Since when `hold` gives a reason to wait. */
  private holdSince?: number;
  private holdGivenUp = false;

  constructor(private o: SafeRestartOptions) {}

  /** True when the server runs under the supervisor, which starts it again on exit code 75. */
  available(): boolean {
    return (this.o.supervised ?? (() => process.env.FACTORY_SUPERVISED === "1"))();
  }

  waiting(): { since: string; reason: string } | undefined {
    return this.state ? { ...this.state } : undefined;
  }

  request(reason: string): "started" | "waiting" | "unsupervised" {
    if (!this.available()) return "unsupervised";
    if (this.state || this.o.refused?.()) return "waiting";
    this.state = { since: new Date().toISOString(), reason };
    this.o.drain();
    this.o.log(`health: restart asked for (${reason}) — no new runs start; restarting once no push, merge or release step runs`);
    try {
      this.o.onRequest?.(reason);
    } catch {
      // a hook that fails must not stop the restart
    }
    // the first check is one tick away
    this.timer = setInterval(() => void this.tick(), this.o.everyMs ?? 5_000);
    this.timer.unref();
    return "started";
  }

  /** One check. Never throws; one at a time. */
  async tick(): Promise<void> {
    if (this.checking || !this.state) return;
    this.checking = true;
    try {
      await this.check();
    } catch (e) {
      const message = (e as Error).message;
      this.say(`error|${message}`, `health: the check failed (${message}); trying again`);
    } finally {
      this.checking = false;
    }
  }

  /** Clears the timer (before the exit, in tests). */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.state = undefined;
    this.told = "";
    this.handedOff = 0;
    this.holdSince = undefined;
    this.holdGivenUp = false;
  }

  /** True while `hold` gives a reason to wait and the time for it has not run out. */
  private held(): boolean {
    if (this.holdGivenUp) return false;
    let what: string | undefined;
    try {
      what = this.o.hold?.();
    } catch {
      return false;
    }
    if (!what) return false;
    const now = (this.o.now ?? Date.now)();
    this.holdSince ??= now;
    const limit = this.o.holdMs ?? UPDATE_HOLD_MS;
    if (now - this.holdSince < limit) {
      this.say(`update|${what}`, `health: waits for the self-update: ${what}`);
      return true;
    }
    this.holdGivenUp = true;
    this.o.log(`health: the self-update did not finish within ${Math.round(limit / 60_000)} minutes; restarting without waiting for it (a cut build or test runs again after the restart; the try is not counted)`);
    return false;
  }

  private async check(): Promise<void> {
    const s = this.o.scheduler;
    if (this.o.blocked?.() || this.o.busy?.() || this.held()) return;
    const held = uncuttableRuns(s);
    if (held.length) {
      const shown = held.slice(0, 5).map((r) => `${r.runId} (${r.step})`).join(", ") + (held.length > 5 ? `, and ${held.length - 5} more` : "");
      return this.say(`held|${held.map((r) => `${r.runId}:${r.step}`).join("|")}`, `health: waits for ${shown}`);
    }
    // nothing is awaited between the step check and the abort, so no run can reach such a step in between
    const ids = s.queue().active.map((a) => a.runId);
    if (ids.length) {
      let ok = false;
      try {
        ok = await s.interrupt(ids, undefined, { resume: (q) => !this.o.watcherResumes?.(q.source) });
      } catch {
        ok = false;
      }
      if (!ok) return this.say("not-stopped", "health: the runs did not stop in time; trying again");
    }
    // a resume that could not be saved would be lost with the process: wait until it is saved
    if (!s.retryResumes()) return this.say("resume-unsaved", "health: a resume could not be saved; trying again");
    // looked at again after the wait, with nothing awaited from here to the exit
    if (!this.state || this.o.blocked?.() || this.o.busy?.() || this.held() || s.queue().active.length > 0) return;
    if (this.o.handOff?.()) {
      // bounded: the other restart may never get to its exit (its journal cannot be written, its check keeps failing)
      if (++this.handedOff <= (this.o.handOffChecks ?? 60)) return this.say("hand-off", "health: the runs are stopped; the self-update installs its version and restarts");
      this.o.log("health: the self-update did not restart the server; restarting without waiting for it");
    }
    this.stop();
    this.o.log("health: restarting");
    this.o.beforeExit();
    (this.o.exit ?? process.exit)(RESTART_CODE);
  }

  private say(key: string, line: string): void {
    if (key === this.told) return;
    this.told = key;
    this.o.log(line);
  }
}

/** The safe restart of a server: it shows as "health" and takes over a restart that already waits. */
export function safeRestartFor(
  ctx: Pick<ApiContext, "scheduler" | "config"> & { restart?: RestartState; opts?: { watchers?: boolean } },
  o: Omit<SafeRestartOptions, "scheduler" | "drain">,
): SafeRestart {
  return new SafeRestart({
    watcherResumes: (source) => ctx.opts?.watchers !== false && watcherResumes(source, ctx.config().watchers),
    ...o,
    scheduler: ctx.scheduler,
    drain: () => {
      ctx.restart = waitingRestart(ctx.restart, "health"); // a restart that already waits keeps its start
      ctx.scheduler.drain(); // the watchers keep running; nothing they queue starts before the restart
    },
  });
}
