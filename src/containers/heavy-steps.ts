import { appendFileSync } from "node:fs";
import { slotWaitText } from "../steps/slot-waits.js";

/** A place of the heavy-step limit; release() gives it back, only once (later calls do nothing). */
export interface HeavySlot {
  release(): void;
}

/** The wait ended because the step's signal aborted; no place is held. */
export class HeavyWaitCancelled extends Error {
  constructor() {
    super("cancelled while waiting for a place for heavy steps");
    this.name = "HeavyWaitCancelled";
  }
}

interface Waiter {
  grant(slot: HeavySlot): void;
}

/**
 * How many heavy steps (shell steps in run containers, #1571) run at once on this computer; one per server process.
 * One current limit (the one of the latest call) applies to every waiter. 0 = no limit. First come, first served.
 */
export class HeavySlots {
  private running = 0;
  private limit = 0;
  private readonly queue: Waiter[] = [];

  inUse(): number {
    return this.running;
  }

  waiting(): number {
    return this.queue.length;
  }

  private make(): HeavySlot {
    let done = false;
    this.running++;
    return {
      release: () => {
        if (done) return;
        done = true;
        this.running--;
        this.drain();
      },
    };
  }

  private fits(): boolean {
    return this.limit === 0 || this.running < this.limit;
  }

  private drain(): void {
    while (this.queue.length > 0 && this.fits()) {
      const head = this.queue.shift();
      head?.grant(this.make());
    }
  }

  /** A place now when one is free and nobody waits (limit 0: always); else undefined. Sets the current limit. */
  tryTake(limit: number): HeavySlot | undefined {
    this.limit = limit;
    this.drain();
    if (this.queue.length > 0 || !this.fits()) return undefined;
    return this.make();
  }

  /** A place even when all are taken: a step that went on through a restart already runs. */
  takeNow(): HeavySlot {
    return this.make();
  }

  /** Sets the current limit, then waits in line for a place. Rejects with HeavyWaitCancelled when `signal` aborts (also when it already has). */
  take(limit: number, signal?: AbortSignal): Promise<HeavySlot> {
    if (signal?.aborted) return Promise.reject(new HeavyWaitCancelled());
    const now = this.tryTake(limit);
    if (now) return Promise.resolve(now);
    return new Promise<HeavySlot>((resolve, reject) => {
      const onAbort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new HeavyWaitCancelled());
        this.drain();
      };
      const waiter: Waiter = {
        grant: (slot) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(slot);
        },
      };
      this.queue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/** The one counter of this server. */
export const heavySteps = new HeavySlots();

/** Runs that wait for a place before a step with a GitHub token (#1590): a restart does not hold for them (see safe-restart). */
const placeWaits = new Set<string>();

/** Marks (or unmarks) a run that waits for a place before its step starts. The step is held again once it starts. */
export function markPlaceWait(runId: string, waiting: boolean): void {
  if (waiting) placeWaits.add(runId);
  else placeWaits.delete(runId);
}

export function isPlaceWaiting(runId: string): boolean {
  return placeWaits.has(runId);
}

export interface HeavyStepLimit {
  readonly slots: HeavySlots;
  readonly limit: number;
}

export function heavyWaitLine(inUse: number, limit: number): string {
  return `⏳ waiting for a place for heavy steps (${inUse} of ${limit} in use)`;
}

export function heavyGoLine(ms: number): string {
  return `▶ a place is free after ${slotWaitText(ms)}; the step starts`;
}

export function heavyCancelledLine(ms: number): string {
  return `■ the run was cancelled after waiting ${slotWaitText(ms)} for a place for heavy steps`;
}

function note(file: string, line: string): void {
  try {
    appendFileSync(file, line + "\n");
  } catch {
    // a log that cannot be written never fails the wait
  }
}

/**
 * Runs `fn` holding a place: waits when every place is taken (the lines go to `logFile`), gives the place back when `fn` settles,
 * however it settles. `running`: the step already runs (kept through a restart) and takes a place at once.
 * When `signal` aborts during the wait, or right after the grant, `fn` is not called and `cancelled()` is returned.
 */
export async function withHeavySlot<T>(
  heavy: HeavyStepLimit,
  o: { logFile: string; signal?: AbortSignal; running?: boolean },
  fn: () => Promise<T>,
  cancelled: () => T,
): Promise<T> {
  let slot: HeavySlot | undefined;
  if (o.running) {
    slot = heavy.slots.takeNow();
  } else {
    slot = o.signal?.aborted ? undefined : heavy.slots.tryTake(heavy.limit);
    if (!slot && !o.signal?.aborted) {
      const began = Date.now();
      note(o.logFile, heavyWaitLine(heavy.slots.inUse(), heavy.limit));
      try {
        slot = await heavy.slots.take(heavy.limit, o.signal);
      } catch (e) {
        if (!(e instanceof HeavyWaitCancelled)) throw e;
        note(o.logFile, heavyCancelledLine(Date.now() - began));
        return cancelled();
      }
      note(o.logFile, heavyGoLine(Date.now() - began));
    }
  }
  if (!slot) return cancelled();
  try {
    if (!o.running && o.signal?.aborted) return cancelled();
    return await fn();
  } finally {
    slot.release();
  }
}
