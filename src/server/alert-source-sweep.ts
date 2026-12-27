import type { AlertSourceHandle } from "../alert-sources/contract.js";
import type { Alert } from "../reliability/alerts.js";

/** How often the server polls the alert sources that plugins supply (#1774). */
export const ALERT_SOURCE_SWEEP_MS = 60_000;
/** A delivery that takes longer than this does not hold back the next sweep. */
export const ALERT_SOURCE_SEND_MS = 30_000;

export interface AlertSourceSweepDeps {
  sources: () => readonly AlertSourceHandle[];
  /** Sends the alerts (sendAlerts); a key that was sent does not go out again. */
  send: (alerts: Alert[], signal?: AbortSignal) => Promise<number>;
  log: (m: string) => void;
  /** True: do nothing (a retired install, #1044). */
  off?: () => boolean;
  /** The deadline of one delivery in ms (default 30000). A test shortens it. */
  sendMs?: number;
}

/** Polls every source at once; the alerts of the sources that answered, in source order. A failing source is already reported by its handle. */
export async function pollAlertSources(sources: readonly AlertSourceHandle[]): Promise<Alert[]> {
  const settled = await Promise.allSettled(sources.map((s) => s.poll()));
  const out: Alert[] = [];
  for (const r of settled) if (r.status === "fulfilled") out.push(...r.value);
  return out;
}

/**
 * Polls the alert sources now and then every `everyMs`, and sends what they answer. Without a source nothing is polled or sent.
 * After the polls settle it checks again that the sweep is still on: a late answer of a stopped or retired install is dropped.
 * The timer is unref'd. `tick` never rejects.
 */
export function startAlertSourceSweep(deps: AlertSourceSweepDeps, everyMs = ALERT_SOURCE_SWEEP_MS): { stop: () => Promise<void>; tick: () => Promise<void> } {
  let stopped = false;
  let running = false;
  let told = false;
  // A delivery that passed its deadline may still run (a hung channel): no second delivery starts before it settles, so they never pile up.
  let delivering = false;
  let activeCancel: AbortController | undefined;
  /** Settles when the delivery in progress is over, its cleanup included. */
  let activeDone: Promise<void> | undefined;
  const sendMs = deps.sendMs ?? ALERT_SOURCE_SEND_MS;
  const isOff = () => stopped || deps.off?.() === true;

  const sendWithin = async (alerts: Alert[]): Promise<"sent" | "late"> => {
    let timer: NodeJS.Timeout | undefined;
    // Only stop() cancels a delivery. The deadline just stops the wait: the alerts of the batch are already recorded as pending, so a
    // slow but healthy batch is finished, not cut. Each command has its own kill time, and `delivering` blocks a second batch.
    const cancel = new AbortController();
    activeCancel = cancel;
    const limit = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), sendMs);
      timer.unref();
    });
    delivering = true;
    const sending = Promise.resolve(deps.send(alerts, cancel.signal)).then(() => "sent" as const);
    // a rejection after the deadline is handled here; the delivery counts as outstanding until it really settles
    const release = () => {
      delivering = false;
      if (activeCancel === cancel) activeCancel = undefined;
    };
    activeDone = sending.then(release, release);
    try {
      return await Promise.race([sending, limit]);
    } finally {
      clearTimeout(timer);
    }
  };

  const run = async (): Promise<void> => {
    try {
      const sources = deps.sources();
      if (!sources.length || delivering) return;
      const alerts = await pollAlertSources(sources);
      if (isOff() || !alerts.length) return;
      const result = await sendWithin(alerts);
      if (result === "late") {
        if (!told) deps.log(`! alert sources: delivery did not finish in ${Math.round(sendMs / 1000)} s`);
        told = true;
      } else {
        told = false;
      }
    } catch (e) {
      if (!told) deps.log(`! alert sources: ${e instanceof Error ? e.name : "error"}`);
      told = true;
    } finally {
      running = false;
    }
  };

  let current: Promise<void> = Promise.resolve();
  /** One sweep; while one is in flight it answers that one (no second poll). */
  const tick = (): Promise<void> => {
    if (running) return current;
    if (isOff()) return Promise.resolve();
    running = true;
    current = run();
    return current;
  };

  void tick();
  const timer = setInterval(() => void tick(), everyMs);
  timer.unref();
  return {
    /** Stops the sweep and cancels a delivery in progress. The answer settles when that delivery is over, so a shutdown can wait for it. */
    stop: (): Promise<void> => {
      stopped = true;
      clearInterval(timer);
      // a delivery in progress is cancelled: its running command is killed and no more commands start
      activeCancel?.abort();
      return activeDone ?? Promise.resolve();
    },
    tick,
  };
}
