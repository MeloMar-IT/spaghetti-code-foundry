// The queue's own watchdog (#913): a slot is free and a ready job does not start. It says why each job is held, makes the
// queue look again, and tells the owner when no reason is known. The watchdog outside the server (ops/watchdog.ts)
// covers a server that is stuck as a whole; this one cannot, because its timer would stand still too.
import { ownLane } from "./lanes.js";
import type { Scheduler } from "./scheduler.js";

/** A job that could start has to wait this long before it counts (also after a start, a drain or a sleep). */
export const STUCK_AFTER_MS = 10 * 60_000;
/** The shortest time between two notices, and between two logs of the same stall. */
export const STUCK_QUIET_MS = 60 * 60_000;
export const QUEUE_WATCH_MS = 60_000;
const LOGGED_JOBS = 20;

export interface QueueWatchOptions {
  scheduler: Pick<Scheduler, "queue" | "holdReasons" | "retry" | "setStuck" | "onPurpose">;
  log: (line: string) => void;
  now?: () => number;
}

export interface QueueStuck { since: string; jobs: number }

export class QueueWatch {
  /** Job → since when it could start, without a break. */
  private ready = new Map<string, number>();
  /** The jobs of the stall that was logged last. */
  private logged = new Set<string>();
  private loggedAt = 0;
  private ticked?: number;
  private told?: QueueStuck;
  private ended?: number;
  private timer?: NodeJS.Timeout;

  constructor(private o: QueueWatchOptions) {}

  start(): void {
    this.stop();
    this.timer = setInterval(() => this.tick(), QUEUE_WATCH_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** What "Your turn" shows: set while jobs do not start for no known reason. */
  notice(): QueueStuck | undefined {
    return this.told ? { ...this.told } : undefined;
  }

  /** The jobs that the queue view calls ready: a slot is free and no lock, limit or cap is named. */
  private readyIds(): string[] {
    const q = this.o.scheduler.queue();
    if (q.concurrency - q.active.filter((a) => !ownLane(a.source)).length <= 0) return [];
    return q.pending.filter((p) => !ownLane(p.source) && !p.waitingFor && !p.limit && !p.capped).map((p) => p.runId);
  }

  /** One look. Never throws. */
  tick(): void {
    try {
      this.look();
    } catch (e) {
      this.o.log(`! queue watchdog: the check failed: ${(e as Error).message}`);
    }
  }

  private look(): void {
    const now = (this.o.now ?? Date.now)();
    // After a sleep every job looks old: the wait starts again.
    if (this.ticked !== undefined && now - this.ticked > 3 * QUEUE_WATCH_MS) this.ready.clear();
    this.ticked = now;
    // A drain, a warm-up or a shutdown holds work back on purpose.
    const ids = this.o.scheduler.onPurpose ? [] : this.readyIds();
    for (const id of [...this.ready.keys()]) if (!ids.includes(id)) this.ready.delete(id);
    for (const id of ids) if (!this.ready.has(id)) this.ready.set(id, now);
    const due = ids.filter((id) => now - this.ready.get(id)! >= STUCK_AFTER_MS);
    if (!due.length) return this.settle([], now);

    const before = this.o.scheduler.holdReasons();
    try {
      this.o.scheduler.retry();
    } catch (e) {
      this.o.log(`✘ queue watchdog: the queue could not look for the next job: ${(e as Error).message}`);
    }
    const left = this.readyIds().filter((id) => due.includes(id));
    const after = this.o.scheduler.holdReasons();
    const unknown = left.filter((id) => after.get(id) === "none");
    this.say(due, before, after, now);
    this.settle(unknown, now);
  }

  private say(due: string[], before: Map<string, string>, after: Map<string, string>, now: number): void {
    if (due.every((id) => this.logged.has(id)) && now - this.loggedAt < STUCK_QUIET_MS) return;
    this.logged = new Set(due);
    this.loggedAt = now;
    this.o.log(`! queue watchdog: a slot is free and ${due.length} job(s) waited more than ${STUCK_AFTER_MS / 60_000} minutes; the queue looked again`);
    const lines = [...before].map(([id, why]) => `queue watchdog: job ${id}: held by ${why}${after.has(id) ? "" : "; started now"}`);
    for (const line of lines.slice(0, LOGGED_JOBS)) this.o.log(line);
    if (lines.length > LOGGED_JOBS) this.o.log(`queue watchdog: and ${lines.length - LOGGED_JOBS} more job(s)`);
  }

  private settle(unknown: string[], now: number): void {
    this.o.scheduler.setStuck(unknown);
    if (!unknown.length) {
      if (this.told) this.ended = now;
      this.told = undefined;
      return;
    }
    // Quiet period: a stall that comes and goes does not tell the owner again at once.
    if (!this.told && this.ended !== undefined && now - this.ended < STUCK_QUIET_MS) return;
    const since = this.told?.since ?? new Date(Math.min(...unknown.map((id) => this.ready.get(id)!))).toISOString();
    this.told = { since, jobs: unknown.length };
  }
}
