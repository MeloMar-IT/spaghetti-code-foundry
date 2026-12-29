import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { factoryHome } from "../home.js";
import { MAX_COMMENTS } from "../work-sources/contract.js";

export const JIRA_POST_LOG_RUNS = 1000;

/** The most keys one run may hold in the file, and the longest key: what every reader of the file accepts. */
export const JIRA_POST_LOG_KEYS = 100;
export const JIRA_POST_KEY_MAX = 120;
/** A work source run records the comments that were there before its question and the ones that answered it: at most MAX_COMMENTS each, and a few keys more. */
export const WORK_POST_LOG_KEYS = 2 * MAX_COMMENTS + 100;

const logSchema = (keys: number) => z.object({ version: z.literal(1), runs: z.record(z.string(), z.array(z.string().max(JIRA_POST_KEY_MAX)).max(keys)) }).strict();
const LogSchema = logSchema(JIRA_POST_LOG_KEYS);
const StrictLogSchema = logSchema(WORK_POST_LOG_KEYS);
/** The Jira log without the count limit per run: a file written with too many keys (the bug of #2062) is read and compacted, not dropped. */
const LegacySchema = z.object({ version: z.literal(1), runs: z.record(z.string(), z.array(z.string().max(JIRA_POST_KEY_MAX))) }).strict();
const IGNORED_KEY = /^ignored:(\d{1,40})$/;
const REJECTED_KEY = /^rejected:(?:upto-)?(\d{1,40})$/;
/**
 * The key that stands for "every numeric reply id up to this one was rejected". It starts with `rejected:` so that older builds keep the
 * run, and an older reader takes the rest as a comment id that does not exist (it ignores it). Exact `rejected:<id>` keys keep their meaning.
 */
export const REJECTED_UPTO = "rejected:upto-";

/**
 * The keys without repeats. The numeric `ignored:` keys are always folded into the largest (a watermark). Only when the result is still
 * over `limit` are the numeric `rejected:` keys folded into one `rejected:upto-<largest>`. Other keys keep their order.
 */
export function compactKeys(keys: readonly string[], limit: number): string[] {
  let topIgnored: string | undefined;
  const rest: string[] = [];
  for (const k of keys) {
    const m = IGNORED_KEY.exec(k);
    if (!m) {
      if (!rest.includes(k)) rest.push(k);
    } else if (topIgnored === undefined || BigInt(m[1]!) > BigInt(topIgnored)) topIgnored = m[1]!;
  }
  const out = topIgnored === undefined ? rest : [...rest, `ignored:${topIgnored}`];
  if (out.length <= limit) return out;
  let topRejected: bigint | undefined;
  const kept: string[] = [];
  for (const k of out) {
    const m = REJECTED_KEY.exec(k);
    if (!m) kept.push(k);
    else if (topRejected === undefined || BigInt(m[1]!) > topRejected) topRejected = BigInt(m[1]!);
  }
  return topRejected === undefined ? out : [...kept, `${REJECTED_UPTO}${topRejected}`];
}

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

  constructor(private readonly file: string, private readonly what = "Jira post log", private readonly strict = false) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.fail(`the ${what} cannot be read; it starts empty`, what);
      return;
    }
    try {
      const json: unknown = JSON.parse(text);
      // the Jira log reads any file with watermark keys and compacts them: a file with too many keys (written before #2062) keeps its
      // records; the file itself is only replaced by the next write
      const parsed = (strict ? StrictLogSchema : LegacySchema).safeParse(json);
      if (!parsed.success) throw new Error("not a post log");
      const limit = strict ? WORK_POST_LOG_KEYS : JIRA_POST_LOG_KEYS;
      let dropped = 0;
      for (const [id, keys] of Object.entries(parsed.data.runs)) {
        const kept = strict ? keys : compactKeys(keys, JIRA_POST_LOG_KEYS);
        if (kept.length > limit) dropped++;
        else this.runs.set(id, new Set(kept));
      }
      if (dropped > 0) this.problem = `the ${what} held ${dropped} run${dropped === 1 ? "" : "s"} with more than ${limit} keys that could not be compacted; they start empty`;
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
    const set = this.strict ? new Set(before ?? []) : new Set(compactKeys([...(before ?? []), key], JIRA_POST_LOG_KEYS));
    set.add(key);
    if (!this.fits(runId, set)) return false;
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
    const set = new Set(this.strict ? keys : compactKeys(keys, JIRA_POST_LOG_KEYS));
    if (!this.fits(runId, set)) return false;
    this.runs.set(runId, set);
    if (this.save()) return true;
    if (before) this.runs.set(runId, before);
    else this.runs.delete(runId);
    return false;
  }

  /** Whether the keys are within what the reader accepts; if not, sets `problem` and answers false (nothing is changed). */
  private fits(runId: string, keys: ReadonlySet<string>): boolean {
    const limit = this.strict ? WORK_POST_LOG_KEYS : JIRA_POST_LOG_KEYS;
    if (keys.size <= limit && [...keys].every((k) => k.length <= JIRA_POST_KEY_MAX)) return true;
    this.problem = `the ${this.what} cannot hold more than ${limit} keys of one run, or a key longer than ${JIRA_POST_KEY_MAX} characters; run ${runId} is not recorded`;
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
      const obj = { version: 1, runs };
      // the last guard: never write what the reader would reject
      if (!(this.strict ? StrictLogSchema : LogSchema).safeParse(obj).success) throw new Error("the post log would not be readable");
      writeFileSync(tmp, JSON.stringify(obj));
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
