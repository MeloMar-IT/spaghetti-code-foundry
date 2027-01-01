import { readFileSync, renameSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
const EXACT_REJECTED = /^rejected:(\d{1,40})$/;
const UPTO_REJECTED = /^rejected:upto-(\d{1,40})$/;
/**
 * The key that stands for "every numeric reply id up to this one was rejected". It starts with `rejected:` so that older builds keep the
 * run, and an older reader takes the rest as a comment id that does not exist (it ignores it). Exact `rejected:<id>` keys keep their meaning.
 * This build reads every numeric `rejected:` key (exact or `upto`) as such a mark, as the #2062 build wrote its mark as one exact key.
 */
export const REJECTED_UPTO = "rejected:upto-";
/**
 * The format key (#2074): a run whose `rejected:` keys were written by this build holds it. In such a run a numeric exact key rejects that
 * comment only, and only `rejected:upto-<n>` keys reject a range. A run without it was written by an older build: its largest numeric
 * `rejected:` key is a mark. The key is not numeric, so every older reader ignores it, and it starts with `rejected:` so older builds keep the run.
 */
export const REJECTED_EXACT = "rejected:format-exact";
/**
 * `rejected:range-<lo>-<hi>` (#2075): every numeric reply id from `lo` to `hi` was rejected, and no comment of the ticket in between
 * was left open (the reply phase builds it from the ticket's comment ids, so a range keeps its gaps). Only a run with the format key
 * holds one. It starts with `rejected:` (older builds keep the run) and is not numeric, so every older reader ignores it. At most 96 characters.
 */
export const REJECTED_RANGE = "rejected:range-";
/** The keys a fold leaves free, so that the #1948 build (which knows only exact keys) can still add its own posts after a rollback. */
export const JIRA_FOLD_FREE = 10;

const cmpBig = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The keys without repeats. The numeric `ignored:` keys are always folded into the largest (a watermark) and kept last. A run with a
 * `rejected:upto-<top>` key also holds the exact `rejected:<top>` key (the #2062 build reads that as its mark), and a run with one exact
 * numeric key also gets the `upto` key (so the #2065 build reads the mark too; not in a run with the `rejected:format-exact` key, where an
 * exact key means that comment only). Only when the result is still over `limit` are the numeric
 * `rejected:` keys folded: the other keys, then the largest exact keys while JIRA_FOLD_FREE keys stay free, then `rejected:upto-<top>`,
 * then the ignored key. The result is the same when it is compacted again. When even the folded keys do not fit, the keys are returned
 * unfolded (the caller refuses them). A run with the `rejected:format-exact` key is never folded: it is returned unfolded and the
 * post log refuses it when it does not fit.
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
  const exactIds: bigint[] = [];
  let top: bigint | undefined;
  let hasUpto = false;
  for (const k of rest) {
    const e = EXACT_REJECTED.exec(k);
    const u = UPTO_REJECTED.exec(k);
    const id = e ? BigInt(e[1]!) : u ? BigInt(u[1]!) : undefined;
    if (id === undefined) continue;
    if (e) exactIds.push(id);
    else hasUpto = true;
    if (top === undefined || id > top) top = id;
  }
  if (top !== undefined) {
    if (hasUpto && !rest.includes(`rejected:${top}`)) {
      rest.push(`rejected:${top}`);
      exactIds.push(top);
    } else if (!hasUpto && exactIds.length === 1 && !rest.includes(REJECTED_EXACT)) rest.push(`${REJECTED_UPTO}${top}`);
  }
  const ignoredKeys = topIgnored === undefined ? [] : [`ignored:${topIgnored}`];
  const out = [...rest, ...ignoredKeys];
  // a run with the format key is never folded into `upto` marks (a mark would reject comments that were not rejected): its keys
  // are returned as they are, and the post log refuses them when they do not fit (the reply phase writes ranges that keep gaps)
  if (out.length <= limit || top === undefined || rest.includes(REJECTED_EXACT)) return out;
  const others = rest.filter((k) => !EXACT_REJECTED.test(k) && !UPTO_REJECTED.test(k));
  const free = limit - others.length - ignoredKeys.length - 1;
  if (free < 1) return out;
  const room = Math.max(1, free - JIRA_FOLD_FREE);
  const exact = [...new Set(exactIds)].sort(cmpBig).slice(-room).map((id) => `rejected:${id}`);
  return [...others, ...exact, `${REJECTED_UPTO}${top}`, ...ignoredKeys];
}

/** The file operations of the asynchronous write: a seam for tests (a held or failing storage). */
export interface PostLogFiles {
  mkdir(dir: string): Promise<unknown>;
  writeFile(file: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(file: string): Promise<void>;
}
export const nodePostLogFiles: PostLogFiles = {
  mkdir: (dir) => mkdir(dir, { recursive: true }),
  writeFile: (file, text) => writeFile(file, text),
  rename: (from, to) => rename(from, to),
  rm: (file) => rm(file, { force: true }),
};

/** One state per file in this process: the run keys, and the asynchronous writes of the file, which run one at a time. */
interface FileState {
  runs: Map<string, Set<string>>;
  /** The asynchronous writes, one after the other. */
  chain: Promise<unknown>;
  /** The asynchronous writes queued or running. */
  pending: number;
}
/** The state of each file by path. A log that replaces another one (a watcher reconfigured) shares its state while a write is pending. */
const owners = new Map<string, FileState>();

/** The posts (and transitions) already delivered, by run: a file written to a temporary name and renamed, so a crash leaves the old one. */
export class JiraPostLog {
  private readonly state: FileState;
  private get runs(): Map<string, Set<string>> {
    return this.state.runs;
  }
  /** Why the file was not used or not written; undefined when all is well. The marker on the ticket guards the posts meanwhile. */
  problem: string | undefined;
  /**
   * Strict mode only (work-source watchers): the file exists but cannot be read or parsed. Nothing is written then, so the
   * original bytes survive until a person fixes the file; the watcher posts and answers nothing meanwhile.
   */
  blocked = false;

  constructor(private readonly file: string, private readonly what = "Jira post log", private readonly strict = false, private readonly files: PostLogFiles = nodePostLogFiles) {
    const live = owners.get(file);
    if (live !== undefined && live.pending > 0) {
      // a write of this file is pending: its memory is the newest, so this log shares it instead of reading the file
      this.state = live;
      return;
    }
    this.state = { runs: new Map(), chain: live?.chain ?? Promise.resolve(), pending: 0 };
    owners.set(file, this.state);
    this.load();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.fail(`the ${this.what} cannot be read; it starts empty`, this.what);
      return;
    }
    try {
      const json: unknown = JSON.parse(text);
      // the Jira log reads any file with watermark keys and compacts them: a file with too many keys (written before #2062) keeps its
      // records; the file itself is only replaced by the next write
      const parsed = (this.strict ? StrictLogSchema : LegacySchema).safeParse(json);
      if (!parsed.success) throw new Error("not a post log");
      const limit = this.strict ? WORK_POST_LOG_KEYS : JIRA_POST_LOG_KEYS;
      let dropped = 0;
      for (const [id, keys] of Object.entries(parsed.data.runs)) {
        let kept = this.strict ? keys : compactKeys(keys, JIRA_POST_LOG_KEYS);
        // the keys added for an older reader may not fit a full record: the record as it was written fits and keeps its history
        if (kept.length > limit && keys.length <= limit) kept = keys;
        if (kept.length > limit) dropped++;
        else this.runs.set(id, new Set(kept));
      }
      if (dropped > 0) this.problem = `the ${this.what} held ${dropped} run${dropped === 1 ? "" : "s"} with more than ${limit} keys that could not be compacted; they start empty`;
    } catch {
      this.fail(`the ${this.what} is broken; it starts empty`, this.what);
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

  /** True when a newer log replaced this one for the same file: this one must not write the file any more. */
  private get retired(): boolean {
    return owners.get(this.file) !== this.state;
  }

  /**
   * True (and `problem` says so) while an asynchronous write of the file is pending, or when a newer log replaced this one. A synchronous
   * change is then refused: it cannot be acknowledged before its snapshot is on disk, and the owner of the file writes it.
   */
  private unavailable(): boolean {
    if (this.state.pending === 0 && !this.retired) return false;
    this.problem = `the ${this.what} is being written; the change is not recorded now, it is tried again`;
    return true;
  }

  has(runId: string, key: string): boolean {
    return this.runs.get(runId)?.has(key) === true;
  }

  /** The keys of a run, in the order they were added. */
  keys(runId: string): string[] {
    return [...(this.runs.get(runId) ?? [])];
  }

  /** Records the key. Answers false when it was not written (strict mode: blocked file or failed write; an asynchronous write pending); then nothing changed in memory either. */
  add(runId: string, key: string): boolean {
    if (this.blocked || this.unavailable() || this.pendingStrict()) return false;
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

  /** Puts exactly these keys on a run, in one write. False when it was not written (or an asynchronous write is pending); then the old keys stay. */
  replace(runId: string, keys: readonly string[]): boolean {
    if (this.blocked || this.unavailable() || this.pendingStrict()) return false;
    const before = this.runs.get(runId);
    const set = new Set(this.strict ? keys : compactKeys(keys, JIRA_POST_LOG_KEYS));
    if (!this.fits(runId, set)) return false;
    this.runs.set(runId, set);
    if (this.save()) return true;
    if (before) this.runs.set(runId, before);
    else this.runs.delete(runId);
    return false;
  }

  /**
   * Like `replace`, but the file is written without blocking the event loop. The writes of one file run one after the other, and each
   * one changes memory only in its turn, so memory is what the file holds when the write ends. "refused": the keys do not fit or the log
   * is blocked (nothing changed). "failed": the write failed (the old file stays, memory goes back to the keys before). "saved": the file
   * holds these keys. Synchronous changes of the file are refused while this write is pending.
   */
  async replaceAsync(runId: string, keys: readonly string[]): Promise<"saved" | "refused" | "failed"> {
    // a strict log that is blocked changes nothing: "failed" keeps the caller waiting, as its sync write did
    if (this.strict && this.blocked) return "failed";
    if (!this.strict && this.blocked) return "refused";
    if (this.retired) {
      this.problem = `the ${this.what} was replaced by a newer log of the same file; the change is not recorded here`;
      return "failed";
    }
    const state = this.state;
    state.pending++;
    const run = state.chain.then(() => this.replaceNow(runId, keys));
    state.chain = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      state.pending--;
    }
  }

  /** One queued write: memory changes, the file is written, and memory goes back when the write failed. */
  private async replaceNow(runId: string, keys: readonly string[]): Promise<"saved" | "refused" | "failed"> {
    const before = this.runs.get(runId);
    // strict logs keep every exact key (a compacting log would fold them into marks)
    const set = new Set(this.strict ? keys : compactKeys(keys, JIRA_POST_LOG_KEYS));
    if (!this.fits(runId, set)) return "refused";
    this.runs.set(runId, set);
    if (await this.writeOnce()) return "saved";
    if (before) this.runs.set(runId, before);
    else this.runs.delete(runId);
    return "failed";
  }

  /** Writes the memory through a temporary name; true when the file holds it. A failure keeps the old file. */
  private async writeOnce(): Promise<boolean> {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      await this.files.mkdir(dirname(this.file));
      await this.files.writeFile(tmp, this.serialize());
      await this.files.rename(tmp, this.file);
      this.problem = undefined;
      return true;
    } catch {
      try {
        await this.files.rm(tmp);
      } catch {
        /* a temporary name that cannot be removed leaves the old file as it is */
      }
      this.problem = this.strict
        ? `the ${this.what} cannot be written; the marker on the item stops a repeated post`
        : "the Jira post log cannot be written; the marker on the ticket stops a repeated post";
      return false;
    }
  }

  /** The file text of the memory now; throws when the reader would not accept it. */
  private serialize(): string {
    const runs: Record<string, string[]> = {};
    for (const [id, keys] of this.runs) runs[id] = [...keys];
    const obj = { version: 1, runs };
    // the last guard: never write what the reader would reject
    if (!(this.strict ? StrictLogSchema : LogSchema).safeParse(obj).success) throw new Error("the post log would not be readable");
    return JSON.stringify(obj);
  }

  /** Whether the keys are within what the reader accepts; if not, sets `problem` and answers false (nothing is changed). */
  private fits(runId: string, keys: ReadonlySet<string>): boolean {
    const limit = this.strict ? WORK_POST_LOG_KEYS : JIRA_POST_LOG_KEYS;
    if (keys.size <= limit && [...keys].every((k) => k.length <= JIRA_POST_KEY_MAX)) return true;
    this.problem = `the ${this.what} cannot hold more than ${limit} keys of one run, or a key longer than ${JIRA_POST_KEY_MAX} characters; run ${runId} is not recorded`;
    return false;
  }

  /**
   * Strict mode: a synchronous change is refused while an asynchronous write of the file is pending, so the two never race. Refusing
   * is safe: the post is then found by its marker at a later check, and the record is written again.
   */
  private pendingStrict(): boolean {
    return this.strict && this.state.pending > 0;
  }

  /** Drops the oldest runs beyond the newest JIRA_POST_LOG_RUNS, never one of `keep` (runs with posts still to deliver). */
  prune(keep: ReadonlySet<string>): void {
    if (this.blocked || this.state.pending > 0 || this.retired) return;
    let over = this.runs.size - JIRA_POST_LOG_RUNS;
    if (over <= 0) return;
    const old = new Map(this.runs);
    for (const id of [...this.runs.keys()]) {
      if (over <= 0) break;
      if (keep.has(id)) continue;
      this.runs.delete(id);
      over--;
    }
    if (!this.save() && this.strict) this.state.runs = old;
  }

  /** Writes the file through a temporary name; true when it is written. A failure keeps the old file. */
  private save(): boolean {
    if (this.blocked || this.unavailable()) return false;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      writeFileSync(tmp, this.serialize());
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
