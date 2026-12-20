import type { StepRecord } from "../engine/state.js";
import { fixCommitOf } from "./fix.js";

/** Failed reads of a story run in a row before it waits for the cooldown. */
export const READ_TRIES = 3;
/** How long a run whose tries ran out waits before it is read again. */
export const READ_COOLDOWN_MS = 6 * 3_600_000;

type RunLoad = { history: Pick<StepRecord, "id" | "ok" | "output">[] } | undefined;

/** A run read without a commit line, or one that could not be read: how often in a row, and from when it is read again. */
type ReadState = "none" | { fails: number; at: number; retryAt?: number };

/**
 * What this process knows of the story runs read for their fix commit (#1625). A run read without a commit is not read again.
 * A run that cannot be read is tried `tries` times, then once after each cooldown, and then goes after the story's runs that
 * still have tries (see toRead). Kept in memory only.
 */
export class FixRunReads {
  private readonly states = new Map<string, ReadState>();
  /** Runs whose tries ran out once: they were logged, and are not logged again, also after a later read worked. */
  private readonly logged = new Set<string>();

  constructor(
    private readonly log: (msg: string) => void,
    private readonly tries = READ_TRIES,
    private readonly cooldownMs = READ_COOLDOWN_MS,
  ) {}

  /** False for a run read without a commit, and for a run that waits out its cooldown. */
  readable(dirName: string, nowMs: number): boolean {
    const state = this.states.get(dirName);
    if (state === "none") return false;
    return state?.retryAt === undefined || nowMs >= state.retryAt;
  }

  /** Never read, or still in its first tries: the run may yet hold the commit, and the clock waits for it. */
  undecided(dirName: string): boolean {
    const state = this.states.get(dirName);
    return state !== "none" && (state?.fails ?? 0) < this.tries;
  }

  /** When the last failed read of the run was (#1642). 0: never read, or the last read worked (with or without a commit). */
  lastTry(dirName: string): number {
    const state = this.states.get(dirName);
    return typeof state === "object" ? state.at : 0;
  }

  /**
   * The runs of one story to read now, in the order to read them (#1667). `dirNames` is newest first. Runs that may still hold
   * the commit (never read, or in their first tries) come first, newest first; then the runs whose tries ran out and whose
   * cooldown is over, the one tried longest ago first. So a newest run that stays unreadable does not keep an older readable
   * run from being read, also when the checks are a cooldown apart.
   */
  toRead(dirNames: readonly string[], nowMs: number): string[] {
    const due = dirNames.filter((d) => this.readable(d, nowMs));
    const spent = due.filter((d) => !this.undecided(d)).sort((a, b) => this.lastTry(a) - this.lastTry(b));
    return [...due.filter((d) => this.undecided(d)), ...spent];
  }

  /** Reads the run's fix commit. A thrown error or `undefined` from `get` is a failed read. */
  load(dirName: string, get: (dirName: string) => RunLoad, nowMs: number): string | undefined {
    let reason = "no such run";
    try {
      const run = get(dirName);
      if (run) {
        const commit = fixCommitOf(run);
        if (commit) this.states.delete(dirName);
        else this.states.set(dirName, "none");
        return commit;
      }
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e);
    }
    this.failed(dirName, reason, nowMs);
    return undefined;
  }

  private failed(dirName: string, reason: string, nowMs: number): void {
    const before = this.states.get(dirName);
    const fails = (typeof before === "object" ? before.fails : 0) + 1;
    if (fails < this.tries) {
      this.states.set(dirName, { fails, at: nowMs });
      return;
    }
    this.states.set(dirName, { fails, at: nowMs, retryAt: nowMs + this.cooldownMs });
    if (this.logged.has(dirName)) return;
    this.logged.add(dirName);
    const hours = Math.trunc(this.cooldownMs / 3_600_000);
    this.log(`run ${dirName} cannot be read for its fix commit after ${this.tries} tries: ${reason}; it is read again every ${hours} hours`);
  }
}
