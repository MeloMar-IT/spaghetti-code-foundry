// What a pr-review watcher keeps between checks and restarts about resumes of a failed run at its posting step (#2009): how many
// times it started one for a run and its number of posting records. The file holds only run ids, small numbers and times:
// never pull request text, never a login. A file that cannot be read is never written over: the watcher then holds its
// recovery (see watcher.ts), so a count is never lost to a restart.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RUN_ID_RE } from "../engine/state.js";
import { factoryHome } from "../home.js";

/**
 * The most runs with a kept count. A count is dropped only when its run is confirmed no longer a recovery target (see
 * keepPostResumeCount in pr-review-watch.ts); when the file is full of other runs, a new run is not resumed (its head is held), so no count is ever reset to make room.
 */
export const POST_RESUMES_MAX_ENTRIES = 500;

const Iso = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
const Small = z.number().int().min(0).max(100);
// Not strict: a key a newer writer adds is ignored.
const FileSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.object({ runId: z.string().max(200).regex(RUN_ID_RE), posts: Small, starts: Small, at: Iso })).max(POST_RESUMES_MAX_ENTRIES),
});

interface Entry { posts: number; starts: number; at: string }

export const postResumesFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "pr-review-resumes", `${encodeURIComponent(watcherId)}.json`);

export class PostResumeStarts {
  /** Why the file was not used or not written; undefined when all is well. */
  problem: string | undefined;
  private memory = false;
  private entries = new Map<string, Entry>();

  constructor(private readonly file: string) {}

  /** True when the file could not be read or understood: the file is never written then, and the watcher holds its recoveries. The watcher reads the file again at each check (#2051). */
  get memoryOnly(): boolean {
    return this.memory;
  }

  load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.unusable();
      return;
    }
    try {
      const p = FileSchema.safeParse(JSON.parse(text));
      if (!p.success) throw new Error("not a resume count file");
      for (const e of p.data.entries) this.entries.set(e.runId, { posts: e.posts, starts: e.starts, at: e.at });
    } catch {
      this.entries.clear();
      this.unusable();
    }
  }

  private unusable(): void {
    this.memory = true;
    this.problem = "the count of review resumes cannot be read; no run is resumed until the file is removed or repaired, and the file is left as it is";
  }

  /** Starts counted for this run while it has this many posting records; 0 when the count belongs to another posting count. */
  starts(runId: string, posts: number): number {
    const e = this.entries.get(runId);
    return e && e.posts === posts ? e.starts : 0;
  }

  /** The run ids that have a kept count. */
  runIds(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Counts one start. False when it cannot be counted: the file cannot be saved, or it is full of unfinished runs (nothing
   * changes then, and `problem` says why). Never throws.
   */
  record(runId: string, posts: number, now: Date): boolean {
    if (!this.entries.has(runId) && this.entries.size >= POST_RESUMES_MAX_ENTRIES) {
      this.problem = `the count of review resumes is full (${POST_RESUMES_MAX_ENTRIES} runs); no further run is resumed until finished runs are dropped`;
      return false;
    }
    const next = new Map(this.entries);
    next.set(runId, { posts, starts: this.starts(runId, posts) + 1, at: now.toISOString() });
    return this.commit(next);
  }

  /** Takes one start back (a resume that was not accepted). Best effort; never throws. */
  undo(runId: string, posts: number): void {
    const e = this.entries.get(runId);
    if (!e || e.posts !== posts) return;
    const next = new Map(this.entries);
    if (e.starts <= 1) next.delete(runId);
    else next.set(runId, { ...e, starts: e.starts - 1 });
    this.commit(next);
  }

  /**
   * Drops the counts of runs that are confirmed no longer a recovery target: `keep` answers for each run id that has one. Best effort; a count that
   * cannot be dropped stays. Never throws.
   */
  retain(keep: (runId: string) => boolean): void {
    const next = new Map([...this.entries].filter(([runId]) => keep(runId)));
    if (next.size !== this.entries.size) this.commit(next);
  }

  /** Saves the whole proposed map, then takes it. A map that cannot be saved is not taken. */
  private commit(next: Map<string, Entry>): boolean {
    if (!this.memory) {
      const tmp = `${this.file}.${process.pid}.tmp`;
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        const entries = [...next].map(([runId, e]) => ({ runId, ...e }));
        writeFileSync(tmp, JSON.stringify({ version: 1, entries }));
        renameSync(tmp, this.file);
      } catch {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // the temporary file may not exist, or its folder is not one: nothing to clean
        }
        this.problem = "the count of review resumes cannot be written";
        return false;
      }
      this.problem = undefined;
    }
    this.entries = next;
    return true;
  }
}
