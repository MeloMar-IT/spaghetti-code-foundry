import { anchorAt, auditLogPath, loadPlaces, logStart, placeAfterCleanUp, placeInLog, readAt, savePlace, savePlaceLocked, withLog, type Place, type RemovedLine } from "./cursor.js";

/**
 * The delivery of the audit log to one sink (#1713). `audit.jsonl` itself is the queue: this reads it in order from a saved place
 * (cursor.ts), so lines of other processes (`scf user create`) and lines written before a crash are sent too. At most one batch
 * is in memory. The audit writer only calls `wake()`, which starts work after the write; it never waits for a sink. The place
 * moves on after the sink answered true, so a line is sent at least once.
 */

export interface AuditSinkLimits {
  batchLines: number;
  /** Also the longest line that is sent; a longer one is dropped and counted. */
  batchBytes: number;
  timeoutMs: number;
  retryFirstMs: number;
  retryMaxMs: number;
  /** How often the log is looked at for lines of other processes. */
  pollMs: number;
}

export const AUDIT_SINK_LIMITS: Readonly<AuditSinkLimits> = Object.freeze({
  batchLines: 100,
  batchBytes: 256 * 1024,
  timeoutMs: 10_000,
  retryFirstMs: 1000,
  retryMaxMs: 60_000,
  pollMs: 1000,
});

/** So many failed tries in a row are shown as a problem, until a send works again. */
export const FAILURES_SHOWN = 3;
/** Dropped lines are shown as a problem for 7 days after the last one; the total is kept. */
const DROPS_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** What a sink may answer besides true and false (#2033): the receiver refuses the lines (a wrong token or address). */
export type AuditSinkAnswer = boolean | "refused";
/** The answers the core accepts besides true and false; every send gets this list, so an older core never sees a new value. */
export const AUDIT_SINK_ANSWERS: readonly "refused"[] = Object.freeze(["refused" as const]);

export interface AuditDeliveryInit {
  name: string;
  send: (lines: readonly string[], signal: AbortSignal, answers?: readonly "refused"[]) => AuditSinkAnswer | PromiseLike<AuditSinkAnswer>;
  log: (message: string) => void;
}

interface Batch {
  lines: string[];
  /** The byte after the last line of the batch. */
  end: number;
}

const NOT_ACCEPTED = "the sink did not accept the lines";
const REFUSED = "the receiver refuses them; check the address and the token of the sink";

interface Failure {
  reason: string;
  refused: boolean;
}

function isRecord(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false; // a cut-off line of a failed write
  }
}

export class AuditDelivery {
  private limits: AuditSinkLimits = AUDIT_SINK_LIMITS;
  private off: () => boolean = () => true;
  private place: Place | undefined;
  private batch: Batch | undefined;
  private sent = 0;
  private failures = 0;
  private reason = "";
  private refused = false; // stays true until a send works, so a refusal is not hidden by a later plain failure
  private logged = new Set<"failing" | "refused">();
  private unsaved = false;
  private inLongLine = false;
  private started = false;
  private disposed = false;
  private pumping = false;
  private scheduled = false;
  private sendRunning = false; // stays true after the deadline until the sink's promise settles
  private epoch = 0; // raised when a clean-up moved the place: an answer from before it does not count
  private delay = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private controller: AbortController | undefined;

  constructor(private readonly init: AuditDeliveryInit) {}

  /** Starts reading. `off` is asked each time; while it is true nothing is read, sent or written. */
  start(off: () => boolean, limits: Partial<AuditSinkLimits> = {}): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.off = off;
    this.limits = { ...AUDIT_SINK_LIMITS, ...limits };
    // now, not in the first pump: a saved place must be settled before a clean-up changes the log
    if (!off()) this.attempt(() => this.findPlace());
    this.pollTimer = setInterval(() => this.wake(), this.limits.pollMs);
    this.pollTimer.unref();
    this.wake();
  }

  /** Looks at the log soon. Only sets a flag and an immediate: never throws, waits, logs or reads. */
  wake(): void {
    if (this.scheduled || this.pumping || this.retryTimer || !this.started || this.disposed) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.pump().catch(() => this.failed("the audit log or the saved place could not be read"));
    });
  }

  /** Stops at once. Nothing is written: the saved place is already right, also after a crash. */
  dispose(): void {
    this.disposed = true;
    this.controller?.abort();
    clearInterval(this.pollTimer);
    clearTimeout(this.retryTimer);
  }

  stats(): { sent: number; dropped: number; failures: number } {
    return { sent: this.sent, dropped: this.place?.dropped ?? 0, failures: this.failures };
  }

  problems(): string[] {
    const out: string[] = [];
    if (this.refused) out.push(`audit lines are not delivered: ${REFUSED}; the lines wait in audit.jsonl`);
    else if (this.failures >= FAILURES_SHOWN) out.push(`audit lines are not delivered (${this.failures} failed tries in a row): ${this.reason}; the lines wait in audit.jsonl`);
    const { dropped = 0, droppedAt = 0 } = this.place ?? {};
    if (dropped > 0 && Date.now() - droppedAt < DROPS_SHOWN_MS) out.push(`${dropped} audit line(s) were dropped before they could be delivered`);
    if (this.unsaved) out.push("the place in the audit log cannot be saved; lines may be sent again after a restart");
    return out;
  }

  /** Under the lock, before the cleaned-up log `tmp` replaces the old one. Throws when the new place cannot be saved: then nothing is removed. */
  beforeCleanUp(removed: readonly RemovedLine[], tmp: string): (() => void) | undefined {
    if (!this.started || this.disposed) return undefined;
    this.findPlace();
    const old = this.place!;
    const next = placeAfterCleanUp(old, removed, tmp);
    savePlaceLocked(this.init.name, old, next);
    return () => {
      this.epoch++;
      this.controller?.abort();
      this.batch = undefined;
      this.place = next;
      const lost = next.dropped - old.dropped;
      // after the lock is free, as every log line here
      if (lost > 0) setImmediate(() => this.log(`${lost} audit line(s) were removed by the clean-up before they could be delivered, ${next.dropped} dropped in all`));
    };
  }

  private log(text: string): void {
    this.attempt(() => this.init.log(`audit sink "${this.init.name}": ${text}`));
  }

  private attempt(fn: () => void): void {
    try {
      fn();
    } catch {
      /* tried again later, or a failing log: neither may reach the caller */
    }
  }

  /** Sets `place` when it is not known yet. Throws when a file cannot be read. */
  private findPlace(): void {
    if (this.place) return;
    const saved = loadPlaces(this.init.name);
    // No saved place: a new sink, or one whose place could never be saved (lock held, disk full) before a restart. The two look
    // the same, so the log is sent from its first line: starting at its end would skip the lines that wait.
    if (saved !== "damaged" && saved.length === 0) this.place = logStart();
    else this.settle(saved === "damaged" ? [] : saved);
    this.save();
  }

  /** Takes the place that belongs to the log; with none the log is sent from its first line: rather twice than never. */
  private settle(places: readonly Place[]): void {
    const found = placeInLog(places);
    this.place = found ?? logStart(Math.max(0, ...places.map((p) => p.dropped)));
    if (!found) this.log("the saved place does not belong to the audit log; it is sent again from its first line");
  }

  private save(): void {
    if (!this.place) return;
    try {
      savePlace(this.init.name, this.place);
      this.unsaved = false;
    } catch {
      if (!this.unsaved) this.log("the place in the audit log could not be saved; it is tried again");
      this.unsaved = true;
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.disposed || this.off()) return;
    this.pumping = true;
    try {
      this.findPlace();
      if (this.unsaved) this.save();
      while (!this.disposed && !this.off()) {
        this.batch ??= this.readBatch();
        if (!this.batch) return;
        const epoch = this.epoch;
        const problem = await this.deliver(this.batch.lines);
        if (this.disposed) return;
        if (epoch !== this.epoch) continue; // the place moved: what is left is read again
        if (problem !== undefined) return this.failed(problem.reason, problem.refused);
        this.sent += this.batch.lines.length;
        const end = this.batch.end;
        this.batch = undefined;
        this.advance(end);
        this.recovered();
      }
    } finally {
      this.pumping = false;
    }
  }

  /** The next lines after the place; undefined when there are none. Steps over cut-off lines and lines that are too long. */
  private readBatch(): Batch | undefined {
    const { batchBytes, batchLines } = this.limits;
    for (;;) {
      const place = this.place!;
      const chunk = withLog(auditLogPath(), (fd, ino, size) => (ino === place.ino && size >= place.offset ? readAt(fd, place.offset, Math.min(size - place.offset, batchBytes)) : undefined));
      if (!chunk) {
        const before = place.offset;
        this.settle([place]);
        if (this.place!.ino === 0) return undefined; // there is no log now
        if (this.place!.ino === place.ino && this.place!.offset === before) return undefined;
        continue;
      }
      const lines: string[] = [];
      let used = 0;
      while (lines.length < batchLines) {
        const nl = chunk.indexOf(10, used);
        if (nl === -1) break;
        const text = chunk.toString("utf8", used, nl);
        if (this.inLongLine) this.inLongLine = false;
        else if (isRecord(text)) lines.push(text);
        used = nl + 1;
      }
      if (lines.length > 0) return { lines, end: place.offset + used };
      if (used === 0) {
        if (chunk.length < batchBytes) return undefined; // the end, or a line that is still being written
        if (!this.inLongLine) {
          place.dropped++;
          place.droppedAt = Date.now();
          this.log(`an audit line longer than ${batchBytes} bytes was dropped, ${place.dropped} dropped in all`);
        }
        this.inLongLine = true;
        used = chunk.length;
      }
      this.advance(place.offset + used);
    }
  }

  private advance(offset: number): void {
    const place = this.place!;
    const anchor = withLog(auditLogPath(), (fd, ino) => (ino === place.ino ? anchorAt(fd, offset) : undefined));
    // a log that was replaced just now keeps the old place: it is settled at the next read
    if (anchor === undefined) return;
    this.place = { ...place, offset, anchor };
    this.save();
  }

  /** Sends once; answers undefined when delivered, or the fixed reason why not. Never an error text of the plugin. */
  private async deliver(lines: readonly string[]): Promise<Failure | undefined> {
    const plain = (reason: string): Failure => ({ reason, refused: false });
    if (this.sendRunning) return plain("send() is still running after its deadline");
    const { timeoutMs } = this.limits;
    const controller = new AbortController();
    this.controller = controller;
    this.sendRunning = true;
    let timer: NodeJS.Timeout | undefined;
    const ended = new Promise<"timeout" | "aborted">((resolve) => {
      controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
      timer = setTimeout(() => {
        resolve("timeout"); // before the abort, so this answer wins
        controller.abort();
      }, timeoutMs);
      timer.unref();
    });
    const answer = new Promise<unknown>((resolve) => resolve(this.init.send(lines.slice(), controller.signal, AUDIT_SINK_ANSWERS)));
    const settled = (): void => {
      this.sendRunning = false;
    };
    answer.then(settled, settled); // also marks a late rejection as handled
    try {
      const r = await Promise.race([answer.then((value) => ({ value })), ended]);
      if (r === "timeout") return plain(`send() did not answer within ${timeoutMs / 1000} s`);
      if (r === "aborted") return plain("send() was stopped");
      if (r.value === true) return undefined;
      if (r.value === "refused") return { reason: REFUSED, refused: true };
      return plain(r.value === false ? NOT_ACCEPTED : "send() gave an answer that is not valid");
    } catch {
      return plain("send() failed");
    } finally {
      clearTimeout(timer);
      this.controller = undefined;
    }
  }

  private failed(reason: string, refused = false): void {
    if (this.disposed) return;
    this.failures++;
    if (refused) {
      this.refused = true;
      if (!this.logged.has("refused")) {
        this.logged.add("refused");
        this.log(`audit lines are not delivered: ${REFUSED}; they wait in audit.jsonl and are tried again`);
      }
    } else {
      this.reason = reason;
      if (this.failures >= FAILURES_SHOWN && !this.logged.has("failing")) {
        this.logged.add("failing");
        this.log(`audit lines are not delivered: ${reason}; they wait in audit.jsonl and are tried again`);
      }
    }
    this.delay = Math.min(this.delay === 0 ? this.limits.retryFirstMs : this.delay * 2, this.limits.retryMaxMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.wake();
    }, this.delay);
    this.retryTimer.unref();
  }

  private recovered(): void {
    if (this.logged.size > 0) this.log("audit lines are delivered again");
    this.logged.clear();
    this.refused = false;
    this.failures = 0;
    this.delay = 0;
  }
}
