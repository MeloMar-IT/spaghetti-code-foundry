import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { factoryHome } from "../home.js";
import { MAX_COMMENTS } from "../work-sources/contract.js";

export const JIRA_POST_LOG_RUNS = 1000;

const logSchema = (keys: number) => z.object({ version: z.literal(1), runs: z.record(z.string(), z.array(z.string().max(120)).max(keys)) }).strict();
const LogSchema = logSchema(100);
/** A work source run records the comments that were there before its question and the ones that answered it: at most MAX_COMMENTS each, and a few keys more. */
const StrictLogSchema = logSchema(2 * MAX_COMMENTS + 100);

/** The posts (and transitions) already delivered, by run: a file written to a temporary name and renamed, so a crash leaves the old one. */
export class JiraPostLog {
  private runs = new Map<string, Set<string>>();
  /** Why the file was not used or not written; undefined when all is well. The marker on the ticket guards the posts meanwhile. */
  problem: string | undefined;
  /**
   * Strict mode only (work-source watchers): the file exists but cannot be read or parsed. Nothing is written then, so the
   * original bytes survive until a person fixes the file; the watcher posts and answers nothing meanwhile.
   */
  blocked = false;

  constructor(private readonly file: string, what = "Jira post log", private readonly strict = false) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.fail(`the ${what} cannot be read; it starts empty`, what);
      return;
    }
    try {
      const parsed = (strict ? StrictLogSchema : LogSchema).safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error("not a post log");
      for (const [id, keys] of Object.entries(parsed.data.runs)) this.runs.set(id, new Set(keys));
    } catch {
      this.fail(`the ${what} is broken; it starts empty`, what);
    }
  }

  private fail(problem: string, what: string): void {
    if (!this.strict) {
      this.problem = problem;
      return;
    }
    this.blocked = true;
    this.problem = `the ${what} cannot be used and is left as it is: fix or remove ${this.file}`;
  }

  has(runId: string, key: string): boolean {
    return this.runs.get(runId)?.has(key) === true;
  }

  /** The keys of a run, in the order they were added. */
  keys(runId: string): string[] {
    return [...(this.runs.get(runId) ?? [])];
  }

  /** Records the key. Answers false when it was not written (strict mode: blocked file or failed write); then nothing changed in memory either. */
  add(runId: string, key: string): boolean {
    if (this.blocked) return false;
    const before = this.runs.get(runId);
    const set = new Set(before ?? []);
    set.add(key);
    this.runs.set(runId, set);
    if (this.save()) return true;
    if (this.strict) {
      if (before) this.runs.set(runId, before);
      else this.runs.delete(runId);
      return false;
    }
    return true;
  }

  /** Puts exactly these keys on a run, in one write. False when it was not written; then the old keys stay. */
  replace(runId: string, keys: readonly string[]): boolean {
    if (this.blocked) return false;
    const before = this.runs.get(runId);
    this.runs.set(runId, new Set(keys));
    if (this.save()) return true;
    if (before) this.runs.set(runId, before);
    else this.runs.delete(runId);
    return false;
  }

  /** Drops the oldest runs beyond the newest JIRA_POST_LOG_RUNS, never one of `keep` (runs with posts still to deliver). */
  prune(keep: ReadonlySet<string>): void {
    if (this.blocked) return;
    let over = this.runs.size - JIRA_POST_LOG_RUNS;
    if (over <= 0) return;
    const old = new Map(this.runs);
    for (const id of [...this.runs.keys()]) {
      if (over <= 0) break;
      if (keep.has(id)) continue;
      this.runs.delete(id);
      over--;
    }
    if (!this.save() && this.strict) this.runs = old;
  }

  /** Writes the file through a temporary name; true when it is written. A failure keeps the old file. */
  private save(): boolean {
    if (this.blocked) return false;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const runs: Record<string, string[]> = {};
      for (const [id, keys] of this.runs) runs[id] = [...keys];
      writeFileSync(tmp, JSON.stringify({ version: 1, runs }));
      renameSync(tmp, this.file);
      this.problem = undefined;
      return true;
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* a temporary name that cannot be removed leaves the old file as it is */
      }
      this.problem = this.strict
        ? `the work source post log cannot be written; the marker on the item stops a repeated post`
        : "the Jira post log cannot be written; the marker on the ticket stops a repeated post";
      return false;
    }
  }
}

export const jiraPostsFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "jira-posts", `${encodeURIComponent(watcherId)}.json`);
