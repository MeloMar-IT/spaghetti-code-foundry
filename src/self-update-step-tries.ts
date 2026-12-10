import type { StepResult } from "./self-update-state.js";

/** How often a step of the in-place install (or of going back) is tried before it counts as failed. */
export const STEP_TRIES = 3;
/** The wait between two tries. */
export const STEP_RETRY_WAIT_MS = 30_000;
const POLL_MS = 1000;

export interface StepTriesOptions {
  /** Fixed words and short SHAs only: it is written to the log. */
  what: string;
  log: (m: string) => void;
  /** Default STEP_TRIES; at least 1. */
  tries?: number;
  /** Default STEP_RETRY_WAIT_MS; 0: no wait. */
  waitMs?: number;
  /** Default: a referenced timer (the supervisor may have nothing else keeping it alive), polled so `stopped` ends it early. */
  sleep?: (ms: number) => Promise<void>;
  /** True: no further try, also not the first. */
  stopped?: () => boolean;
}

const timer = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Waits `ms`, in short pieces so that `stopped` ends the wait early. The timers are not unref'd. */
async function waitFor(ms: number, stopped: (() => boolean) | undefined): Promise<void> {
  let left = ms;
  while (left > 0 && !stopped?.()) {
    const part = Math.min(left, POLL_MS);
    await timer(part);
    left -= part;
  }
}

/**
 * Runs a step, and runs it again when it fails, up to `tries` times in all. Never starts a try after a stop (checked before each try, also the first); never retries a killed step.
 * Returns the last result.
 */
export async function runWithTries(run: () => Promise<StepResult>, o: StepTriesOptions): Promise<StepResult> {
  const tries = Math.max(1, Math.trunc(o.tries ?? STEP_TRIES));
  const waitMs = Math.max(0, o.waitMs ?? STEP_RETRY_WAIT_MS);
  let r: StepResult = { ok: false, output: "" };
  for (let n = 1; n <= tries; n++) {
    if (o.stopped?.()) return r;
    if (n > 1) o.log(`${o.what}: try ${n} of ${tries}`);
    r = await run();
    if (r.ok) return r;
    if (r.killed || o.stopped?.()) return r;
    if (n === tries) {
      o.log(`${o.what} failed (try ${n} of ${tries}); no more tries`);
      return r;
    }
    const seconds = Math.round(waitMs / 1000);
    o.log(`${o.what} failed (try ${n} of ${tries}); it is tried again ${waitMs < 1000 ? "at once" : `in ${seconds} seconds`}`);
    if (waitMs > 0) {
      if (o.sleep) await o.sleep(waitMs);
      else await waitFor(waitMs, o.stopped);
    }
    if (o.stopped?.()) return r;
  }
  return r;
}
