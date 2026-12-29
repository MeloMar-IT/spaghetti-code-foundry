// What a watcher keeps between checks and restarts about retries of failed stories (#2063): a person removed the failed
// label, but the start is held, so the story wears the waiting label. The file holds only issue numbers, run ids and
// times: never issue text, never a login. A file that cannot be read or understood is never written over, and the
// watcher then leaves the affected labels alone (`unavailable`). An ask is never evicted to make room: when the file is
// full, a new ask is refused.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RUN_ID_RE } from "../engine/state.js";

export const RETRY_ASKS_MAX = 1000;

const Iso = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
const FileSchema = z.object({
  version: z.literal(1),
  repo: z.string().max(300),
  asks: z.array(z.object({ issue: z.number().int().positive(), runId: z.string().max(100).regex(RUN_ID_RE), at: Iso })).max(RETRY_ASKS_MAX),
});
const VersionOnly = z.object({ version: z.number() });

/** The file of a watcher: next to the runs folder. */
export const retryAsksFile = (runsDir: string, watcherId: string): string => join(dirname(runsDir), "retry-asks", `${encodeURIComponent(watcherId)}.json`);

export class RetryAsks {
  /** Why the file was not used or not written; undefined when all is well. */
  problem: string | undefined;
  private loaded = false;
  private blocked = false;
  private asks = new Map<number, { runId: string; at: string }>();

  constructor(private readonly file: string, private readonly repo: string) {}

  /** True when the file cannot be used now (read error, unsupported version): the state of the asks is not known. */
  get unavailable(): boolean {
    this.ensure();
    return this.blocked;
  }

  /** The run id the retry of this issue replaces. */
  get(issue: number): string | undefined {
    this.ensure();
    return this.asks.get(issue)?.runId;
  }

  has(issue: number, runId: string): boolean {
    return this.get(issue) === runId;
  }

  /** Saves a retry. False when it cannot be saved (nothing is kept then, and `problem` says why). Never throws. */
  remember(issue: number, runId: string, at: string): boolean {
    this.ensure();
    if (this.blocked) return false;
    if (!RUN_ID_RE.test(runId) || runId.length > 100) {
      this.problem = "the retry cannot be remembered: the run id is not valid";
      return false;
    }
    if (!this.asks.has(issue) && this.asks.size >= RETRY_ASKS_MAX) {
      this.problem = `the retries asked for are full (${RETRY_ASKS_MAX}); no further retry is remembered until some have started`;
      return false;
    }
    const next = new Map(this.asks);
    next.set(issue, { runId, at });
    return this.commit(next);
  }

  /** Forgets the retry of this issue. No write without an entry. A failed save is reported in `problem`; the memory still forgets. */
  forget(issue: number): void {
    this.ensure();
    if (this.blocked || !this.asks.has(issue)) return;
    const next = new Map(this.asks);
    next.delete(issue);
    this.commit(next, true);
  }

  private commit(next: Map<number, { runId: string; at: string }>, takeAnyway = false): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const text = JSON.stringify({ version: 1, repo: this.repo, asks: [...next].map(([issue, e]) => ({ issue, ...e })) });
      const tmp = `${this.file}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, text);
        renameSync(tmp, this.file);
      } catch (e) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // nothing to clean
        }
        throw e;
      }
    } catch {
      this.problem = "the retries asked for cannot be written";
      if (takeAnyway) this.asks = next;
      return false;
    }
    this.problem = undefined;
    this.asks = next;
    return true;
  }

  /** Reads the file; tried again at each call until it has been read. */
  private ensure(): void {
    if (this.loaded) return;
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.loaded = true;
        this.blocked = false;
        return;
      }
      this.blocked = true;
      this.problem = "the retries asked for cannot be read; labels of retries are left alone until the file can be read";
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.damaged();
      return;
    }
    const v = VersionOnly.safeParse(json);
    if (v.success && v.data.version !== 1) {
      this.blocked = true;
      this.problem = "the file of retries asked for is of a newer version; it is left as it is, and labels of retries are left alone";
      return;
    }
    const p = FileSchema.safeParse(json);
    if (!p.success) {
      this.damaged();
      return;
    }
    this.blocked = false;
    this.loaded = true;
    // the file of another repository is not ours: start empty (it is replaced at the next write)
    if (p.data.repo !== this.repo) return;
    for (const a of p.data.asks) this.asks.set(a.issue, { runId: a.runId, at: a.at });
  }

  /**
   * A file that is not understood is left as it is (it may hold the only record of the retries): the store stays unavailable,
   * nothing is written over it, and it is read again at each check, so a repaired file is taken up again.
   */
  private damaged(): void {
    this.blocked = true;
    this.problem = "the retries asked for cannot be understood; the file is left as it is, and labels of retries are left alone until it is repaired";
  }
}
