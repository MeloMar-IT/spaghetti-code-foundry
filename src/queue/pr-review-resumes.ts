// What a pr-review watcher keeps between checks and restarts about resumes of a failed run at its posting step (#2009): how many
// times it started one for a run and its number of posting records. The file holds only run ids, small numbers and times:
// never pull request text, never a login. A file that cannot be read is never written over: the watcher then holds its
// recovery (see watcher.ts), so a count is never lost to a restart.
// Parked counts (#2052) are kept in a sibling file (see parkedCountsFile). The main file stays version 1 with its entries
// only, so a previous version reads it exactly as before and never sees, nor overwrites, the parked counts.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RUN_ID_RE } from "../engine/state.js";
import { factoryHome } from "../home.js";
import type { CountFate } from "./pr-review-watch.js";

/**
 * The most runs with an active count. A count is dropped only when its run is confirmed no longer a recovery target (see
 * postResumeCountFate in pr-review-watch.ts); when the file is full of other runs, a new run is not resumed (its head is held), so no count is ever reset to make room.
 */
export const POST_RESUMES_MAX_ENTRIES = 500;
/**
 * The most parked counts (#2052): counts of runs whose pull request has another head, is closed or is not listed. They stay
 * (a head that comes back or a reopened pull request must not give fresh starts) and take no active slot. They are never
 * evicted: when this many are parked, a further count stays active instead.
 */
export const POST_RESUMES_MAX_PARKED = 5000;

const Iso = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
const Small = z.number().int().min(0).max(100);
const EntryRow = z.object({ runId: z.string().max(200).regex(RUN_ID_RE), posts: Small, starts: Small, at: Iso });
// Not strict: a key a newer writer adds is ignored.
const FileSchema = z.object({
  version: z.literal(1),
  entries: z.array(EntryRow).max(POST_RESUMES_MAX_ENTRIES),
});
const ParkedFileSchema = z.object({
  version: z.literal(1),
  parked: z.array(EntryRow).max(POST_RESUMES_MAX_PARKED),
});

interface Entry { posts: number; starts: number; at: string }

export const postResumesFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "pr-review-resumes", `${encodeURIComponent(watcherId)}.json`);

/** The file that holds the parked counts of the store whose main file is `file` (#2052). */
export const parkedCountsFile = (file: string): string => `${file}.parked`;

export class PostResumeStarts {
  /** Why the file was not used or not written; undefined when all is well. */
  problem: string | undefined;
  private memory = false;
  private entries = new Map<string, Entry>();
  private parked = new Map<string, Entry>();
  // whether the parked file exists on disk (it is then kept in step, even when empty)
  private parkedFileExists = false;

  constructor(private readonly file: string) {}

  /** True when the file could not be read or understood: the file is never written then, and the watcher holds its recoveries. The watcher reads the file again at each check (#2051). */
  get memoryOnly(): boolean {
    return this.memory;
  }

  load(): void {
    try {
      const text = this.readText(this.file);
      const parkedText = this.readText(parkedCountsFile(this.file));
      this.parkedFileExists = parkedText !== undefined;
      if (text !== undefined) {
        const p = FileSchema.safeParse(JSON.parse(text));
        if (!p.success) throw new Error("not a resume count file");
        for (const e of p.data.entries) this.entries.set(e.runId, { posts: e.posts, starts: e.starts, at: e.at });
      }
      if (parkedText !== undefined) {
        const q = ParkedFileSchema.safeParse(JSON.parse(parkedText));
        if (!q.success) throw new Error("not a parked resume count file");
        for (const e of q.data.parked) {
          const active = this.entries.get(e.runId);
          if (!active) this.parked.set(e.runId, { posts: e.posts, starts: e.starts, at: e.at });
          // in both files (a previous version may have recorded a start on a parked run): the larger count is kept, so no
          // exhaustion is ever lost to a rollback
          else if (active.posts === e.posts && e.starts > active.starts) this.entries.set(e.runId, { ...active, starts: e.starts });
        }
      }
    } catch {
      this.entries.clear();
      this.parked.clear();
      this.unusable();
    }
  }

  /** The text of a file, or undefined when there is no such file. Any other failure to read it is thrown. */
  private readText(path: string): string | undefined {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }

  private unusable(): void {
    this.memory = true;
    this.problem = "the count of review resumes cannot be read; no run is resumed until the file is removed or repaired, and the file is left as it is";
  }

  /** Starts counted for this run while it has this many posting records; 0 when the count belongs to another posting count. */
  starts(runId: string, posts: number): number {
    const e = this.entries.get(runId) ?? this.parked.get(runId);
    return e && e.posts === posts ? e.starts : 0;
  }

  /** The run ids that have an active count (parked counts are left out: their pull request is not a target now). */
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
    const nextParked = new Map(this.parked);
    nextParked.delete(runId);
    return this.commit(next, nextParked);
  }

  /** Takes one start back (a resume that was not accepted). Best effort; never throws. */
  undo(runId: string, posts: number): void {
    const e = this.entries.get(runId);
    if (!e || e.posts !== posts) return;
    const next = new Map(this.entries);
    if (e.starts <= 1) next.delete(runId);
    else next.set(runId, { ...e, starts: e.starts - 1 });
    this.commit(next, this.parked);
  }

  /**
   * Settles each kept count by `fate`: `drop` deletes it (the run can never be a target again), `park` moves it out of the
   * active slots but keeps it, `keep` leaves it. A parked count is only ever dropped, never evicted. Best effort; a change
   * that cannot be saved changes nothing. Never throws.
   */
  retain(fate: (runId: string) => CountFate): void {
    const next = new Map<string, Entry>();
    const nextParked = new Map<string, Entry>();
    let room = POST_RESUMES_MAX_PARKED - this.parked.size;
    let changed = false;
    for (const [runId, e] of this.entries) {
      const f = fate(runId);
      if (f === "drop") changed = true;
      else if (f === "park" && room > 0) {
        room--;
        nextParked.set(runId, e);
        changed = true;
      } else next.set(runId, e);
    }
    for (const [runId, e] of this.parked) {
      if (fate(runId) === "drop") changed = true;
      else nextParked.set(runId, e);
    }
    if (changed) this.commit(next, nextParked);
  }

  /**
   * Saves the whole proposed maps, then takes them. A change that cannot be saved is not taken. Two files are written:
   * - a change that parks a count writes the parked file first and the main file second, so a count is never in neither file;
   * - any other change writes the main file first: that save is the commit point (a start saved there counts). A failed write
   *   of the parked file after it is only reported: an id left in both files counts as active on the next load.
   */
  private commit(next: Map<string, Entry>, nextParked: Map<string, Entry>): boolean {
    if (!this.memory && !this.save(next, nextParked)) return false;
    this.entries = next;
    this.parked = nextParked;
    return true;
  }

  /** Writes the two files for the proposed maps. False when the change is not saved (the caller then takes nothing). */
  private save(next: Map<string, Entry>, nextParked: Map<string, Entry>): boolean {
    const entries = [...next].map(([runId, e]) => ({ runId, ...e }));
    const parked = [...nextParked].map(([runId, e]) => ({ runId, ...e }));
    const mainText = JSON.stringify({ version: 1, entries });
    const parkedText = JSON.stringify({ version: 1, parked });
    const writeParked = nextParked.size > 0 || this.parkedFileExists;
    const parkGained = [...nextParked.keys()].some((id) => !this.parked.has(id));
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (parkGained) {
        if (writeParked) writeAtomic(parkedCountsFile(this.file), parkedText);
        writeAtomic(this.file, mainText);
      } else {
        writeAtomic(this.file, mainText);
      }
    } catch {
      this.problem = "the count of review resumes cannot be written";
      return false;
    }
    this.problem = undefined;
    if (!parkGained && writeParked) {
      try {
        writeAtomic(parkedCountsFile(this.file), parkedText);
        this.parkedFileExists = true;
      } catch {
        this.problem = "the parked counts of review resumes cannot be written; the change is saved, and a run left in both files counts as active";
      }
    } else if (writeParked) this.parkedFileExists = true;
    return true;
  }
}

/** Writes a file through a temporary file and a rename: the old file is replaced only when the new one is complete. Throws on failure. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the temporary file may not exist, or its folder is not one: nothing to clean
    }
    throw e;
  }
}
