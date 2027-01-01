import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { RunSummary } from "../engine/state.js";
import { baseStopIssue, MAX_STOP_FILE, parseBaseStop, type BaseStop, type LiveRed } from "../red-base.js";
import { ownerRepo } from "./detectors.js";

/** A baseline stop record with the repository of its run. */
export interface RunStop { repo: string; stop: BaseStop }

/** The part of an open stop file that the reader uses; a file handle from `fs/promises` has it. */
export interface StopFileHandle {
  stat(): Promise<Pick<Stats, "isFile" | "size" | "ino" | "mtimeMs" | "ctimeMs">>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export interface BaseStopReaderOptions {
  /** The largest record read; a larger one gives no stop. Default `MAX_STOP_FILE`. */
  maxBytes?: number;
  /** How long one run's file may take (open, stat, read, close) before the run is left out of this check. */
  opTimeoutMs?: number;
  /** How long one check may read in all; the runs after that are left out of this check. */
  totalTimeoutMs?: number;
  /** The most reads that may be unsettled at once, across all runs and checks. Default 4. */
  maxPending?: number;
  /** Opens a stop file; the default is a non-blocking read-only open. */
  openFile?: (path: string) => Promise<StopFileHandle>;
}

const YIELD_EVERY = 25;
const OP_TIMEOUT_MS = 2_000;
const TOTAL_TIMEOUT_MS = 10_000;
const MAX_PENDING = 4;
const STOP_FILE = "baseline-stop.json";

interface Entry { key: string; stop: BaseStop | undefined }
type Bounded<T> = { done: true; value: T } | { done: false };

/**
 * Reads the stop records (baseline-stop.json) of the failed runs that have one, with the same rules as `readBaseStop`.
 * Reads are asynchronous and never go past `maxBytes` + 1 bytes. A record that has not changed (same inode, size and
 * times, same run and issue) is not read or parsed again. Yields to the event loop after every parsed record and
 * after every 25 candidate runs. Each run has `opTimeoutMs`, and one check has `totalTimeoutMs`; a run that does not
 * finish in time is left out of this check (`skipped`). Reads that have not settled are kept in `pending`, one per
 * run, across all checks: a run with one gets no new read, and no new read starts while `maxPending` are unsettled.
 * A slot is freed only when its read actually settles, so stalled storage cannot pile up reads.
 * Never throws: an I/O error gives no stop for this check and is not cached.
 */
export class BaseStopReader {
  private readonly entries = new Map<string, Entry>();
  /** The reads that have not settled, by run folder. */
  private readonly pending = new Map<string, Promise<Bounded<BaseStop | undefined>>>();
  private readonly maxBytes: number;
  private readonly opTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly maxPending: number;
  private readonly openFile: (path: string) => Promise<StopFileHandle>;
  private parseCount = 0;
  private readCount = 0;
  private skippedLast = 0;

  constructor(opts: BaseStopReaderOptions = {}) {
    this.maxBytes = opts.maxBytes ?? MAX_STOP_FILE;
    this.opTimeoutMs = opts.opTimeoutMs ?? OP_TIMEOUT_MS;
    this.totalTimeoutMs = opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
    this.maxPending = opts.maxPending ?? MAX_PENDING;
    this.openFile = opts.openFile ?? ((path) => open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)));
  }

  /** How many records were parsed so far. */
  get parsed(): number { return this.parseCount; }
  /** How many file reads were made so far. */
  get reads(): number { return this.readCount; }
  /** How many runs are in the cache. */
  get cached(): number { return this.entries.size; }
  /** How many runs the last `read` left out because their read was stuck or the check ran out of time. */
  get skipped(): number { return this.skippedLast; }

  async read(runs: RunSummary[]): Promise<RunStop[]> {
    const todo: { run: RunSummary; repo: string; issue: number }[] = [];
    for (const run of runs) {
      const repo = ownerRepo(run);
      const issue = repo ? baseStopIssue(run) : undefined;
      if (repo && issue !== undefined) todo.push({ run, repo, issue });
    }
    // drop the runs that are not passed in before any entry is added
    const keep = new Set(todo.map((t) => t.run.runDir));
    for (const dir of [...this.entries.keys()]) if (!keep.has(dir)) this.entries.delete(dir);
    const deadline = Date.now() + this.totalTimeoutMs;
    this.skippedLast = 0;
    const out: RunStop[] = [];
    let count = 0;
    for (const { run, repo, issue } of todo) {
      if (count > 0 && count % YIELD_EVERY === 0) await setImmediate();
      count++;
      const left = deadline - Date.now();
      const r = left > 0 ? await this.bounded(run, issue, Math.min(this.opTimeoutMs, left)) : { done: false as const };
      if (!r.done) {
        this.skippedLast++;
        continue;
      }
      if (r.value) out.push({ repo, stop: r.value });
    }
    return out;
  }

  /** One run's read, given at most `ms`. A read that runs past it is kept in `stuck` until it ends. */
  private async bounded(run: RunSummary, issue: number, ms: number): Promise<Bounded<BaseStop | undefined>> {
    const dir = run.runDir;
    if (this.pending.has(dir) || this.pending.size >= this.maxPending) return { done: false };
    // the slot is freed when the read settles, also when the caller has already given up on it
    const work = this.one(run, issue).then((value): Bounded<BaseStop | undefined> => {
      this.pending.delete(dir);
      return { done: true, value };
    });
    this.pending.set(dir, work);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Bounded<BaseStop | undefined>>((resolve) => {
      timer = setTimeout(() => resolve({ done: false }), ms);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reads one run's record; never throws. */
  private async one(run: RunSummary, issue: number): Promise<BaseStop | undefined> {
    let fh: StopFileHandle | undefined;
    try {
      // non-blocking open, so a pipe without a writer cannot stall the check; the type is checked on the handle
      fh = await this.openFile(join(run.runDir, STOP_FILE));
      const st = await fh.stat();
      if (!st.isFile()) {
        this.entries.delete(run.runDir);
        return undefined;
      }
      const key = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}|${run.runId}|${issue}`;
      const hit = this.entries.get(run.runDir);
      if (hit?.key === key) return hit.stop;
      let stop: BaseStop | undefined;
      if (st.size <= this.maxBytes) {
        const text = await this.text(fh);
        if (text !== undefined) {
          stop = parseBaseStop(run.runId, issue, text);
          this.parseCount++;
        }
      }
      this.entries.set(run.runDir, { key, stop });
      await setImmediate();
      return stop;
    } catch {
      this.entries.delete(run.runDir);
      return undefined;
    } finally {
      try {
        await fh?.close();
      } catch {
        // a handle that fails to close is dropped; nothing else holds it
      }
    }
  }

  /** The text of the open file; undefined when more than maxBytes arrive. */
  private async text(fh: StopFileHandle): Promise<string | undefined> {
    const buf = Buffer.alloc(this.maxBytes + 1);
    let pos = 0;
    while (pos < buf.length) {
      this.readCount++;
      const { bytesRead } = await fh.read(buf, pos, buf.length - pos, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
    }
    return pos > this.maxBytes ? undefined : buf.toString("utf8", 0, pos);
  }
}

/**
 * The runs whose baseline stop the red-base handling took over. Only the watcher's recorded red state counts as
 * that handling: a stop is covered when a live state (`liveReds`, read from red-base.json) names the same repository,
 * branch and commit and lists every failing test of the stop. Without a state (no record, a failed save, a head that
 * could not be read, or an unreadable state file: `reds` undefined), nothing is covered and every stop stays counted.
 */
export function redStopRuns(stops: RunStop[], reds: readonly LiveRed[] | undefined): Set<string> {
  const covered = new Set<string>();
  if (!reds) return covered;
  for (const { repo, stop } of stops) {
    if (stop.gate) continue;
    const failing = reds.find((r) => r.repo === repo && r.branch === stop.branch && r.commit === stop.commit)?.failing;
    if (failing && stop.failing.every((t) => failing.includes(t))) covered.add(stop.runId);
  }
  return covered;
}
