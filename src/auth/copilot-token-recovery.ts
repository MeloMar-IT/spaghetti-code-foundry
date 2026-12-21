import { lstatSync } from "node:fs";
import { type CopilotPendingOutcome, tryResolveCopilotTokenPending } from "./copilot-token.js";
import { copilotTokenPendingPath } from "./copilot-token-pending.js";

/** Delays of the first retries after the start-up attempt, then the delay of the periodic ones (#1685). */
export const COPILOT_RECOVERY_RETRY_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000];
export const COPILOT_RECOVERY_EVERY_MS = 5 * 60_000;

export interface CopilotRecoveryOptions {
  log?: (message: string) => void;
  /** Skips an attempt (retired install); the timer stays. */
  off?: () => boolean;
  retryMs?: readonly number[];
  everyMs?: number;
  /** Lock wait of one attempt. The wait blocks the event loop, so it stays short. */
  waitMs?: number;
  /** Test hook: every attempt, and "done" when the record is gone. */
  onAttempt?: (outcome: CopilotPendingOutcome) => void;
}

/** True only when the record is confirmed absent; any other error means it may still be there. */
function recordGone(): boolean {
  try {
    lstatSync(copilotTokenPendingPath());
    return false;
  } catch (e) {
    return typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT";
  }
}

/**
 * Settles the record of an unfinished Copilot token change at server start. The first attempt runs now; while the
 * record stays (lock held by another process, unreadable record or log), it is tried again after each of `retryMs`,
 * then every `everyMs`. Gives the function that stops it. Timers never keep the process alive.
 */
export function startCopilotTokenRecovery(o?: CopilotRecoveryOptions): () => void {
  const retryMs = o?.retryMs ?? COPILOT_RECOVERY_RETRY_MS;
  const everyMs = o?.everyMs ?? COPILOT_RECOVERY_EVERY_MS;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let retryIndex = 0;
  let lastFailed: string | undefined;
  let saidLocked = false;
  let saidPeriodic = false;

  const say = (message: string): void => {
    try {
      o?.log?.(message);
    } catch {
      // the log itself must not stop the server
    }
  };
  const hook = (outcome: CopilotPendingOutcome): void => {
    try {
      o?.onAttempt?.(outcome);
    } catch {
      // a test hook must not break the driver
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    let delay = everyMs;
    const next = retryMs[retryIndex];
    if (next !== undefined) {
      retryIndex++;
      delay = next;
    } else if (!saidPeriodic) {
      saidPeriodic = true;
      say("audit: an unfinished Copilot token change is still not resolved; it is tried again every few minutes");
    }
    timer = setTimeout(tick, delay);
    timer.unref();
  };

  const attempt = (): void => {
    const { outcome, message } = tryResolveCopilotTokenPending(o?.waitMs ?? 500);
    hook(outcome);
    if (outcome === "locked") {
      if (!saidLocked) {
        saidLocked = true;
        say("audit: an unfinished Copilot token change waits for auth.lock; it is tried again");
      }
    } else if (outcome === "failed") {
      if (message !== lastFailed) {
        lastFailed = message;
        if (message) say(message);
      }
    } else if (message) {
      say(message);
    }
    // the line is written (or was there), but removing the record can fail: look again, never write a second line
    if ((outcome === "done" || outcome === "written") && recordGone()) return;
    schedule();
  };

  const tick = (): void => {
    if (stopped) return;
    if (o?.off?.()) {
      schedule();
      return;
    }
    if (recordGone()) {
      hook("done");
      return;
    }
    attempt();
  };

  attempt();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
}
