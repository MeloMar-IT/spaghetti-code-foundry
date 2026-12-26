import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../engine/policy-store.js";
import { factoryHome } from "../flow/load.js";
import { acquireLock, releaseLock } from "../home-migrate.js";
import { endsMidLine, logFile, logLine, olderLogFile, writeLog, type LogEntry } from "./guard.js";

/**
 * The story ledger (#1844): one line for each bug story made, in `monitor-stories.jsonl`. The monitor log rotates and drops its oldest
 * lines, so the daily limits cannot be counted from it alone. The ledger never rotates; it is only pruned of lines older than 3 days.
 * A story whose ledger line could not be written is kept in its fault record (`owed`, see story-accounting.ts) until the ledger has it.
 * The count is the union of the ledger, the owed stories and the two log files, one story once. (A cut log line of a long repository name
 * is counted again: an overcount is the safe side of a limit.)
 */

const home = (): string => process.env.FACTORY_HOME ?? factoryHome();
export const storyLedgerFile = (): string => join(home(), "monitor-stories.jsonl");
const lockOf = (ledger: string): string => join(dirname(ledger), "monitor-stories.lock");

const KEEP_MS = 3 * 24 * 3600_000;
const PRUNE_BYTES = 64 * 1024;
const APPEND_WAIT_MS = 2000;
const SETTLE_WAIT_MS = 1000;
/** `logLine` cuts the repository to this many characters: a log line of a longer name does not show which repository it is. */
const REPO_CUT = 100;
const FULL_REPO_CUT = 200;

export interface LedgerOptions {
  /** The ledger file (default: the data folder's). The lock folder lies beside it. */
  ledger?: string;
  /** How long to wait for the lock. */
  waitMs?: number;
  /** The reference time of the pruning (default: the time of the lines written). */
  now?: Date;
  pruneBytes?: number;
  keepMs?: number;
}

interface Story {
  at: number;
  line: string;
  detector?: string;
  repo?: string;
  /** The whole repository name, when the line has it (a ledger line does; a log line has it cut). */
  full?: string;
  issue?: number;
  id?: string;
}

/** A story made that is not in the ledger, as the fault record has it (`owed`). */
export interface StoryNote {
  repo: string;
  issue: number;
  at: string;
  detector: string;
}

function parseStory(line: string): Story | undefined {
  if (!line.includes('"story-made"')) return undefined;
  try {
    const e = JSON.parse(line) as Record<string, unknown> | null;
    if (!e || e.event !== "story-made" || typeof e.at !== "string") return undefined;
    const at = Date.parse(e.at);
    if (Number.isNaN(at)) return undefined;
    return {
      at, line,
      ...(typeof e.detector === "string" ? { detector: e.detector } : {}),
      ...(typeof e.repo === "string" ? { repo: e.repo } : {}),
      ...(typeof e.rk === "string" ? { full: e.rk } : {}),
      ...(typeof e.issue === "number" && Number.isInteger(e.issue) ? { issue: e.issue } : {}),
      ...(typeof e.id === "string" ? { id: e.id } : {}),
    };
  } catch {
    return undefined; // a broken line is not an entry
  }
}

type Read = { state: "ok"; stories: Story[] } | { state: "missing" } | { state: "error" };

function readStories(file: string): Read {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? { state: "missing" } : { state: "error" };
  }
  return { state: "ok", stories: text.split("\n").flatMap((l) => parseStory(l) ?? []) };
}

const repoOf = (s: Story): string | undefined => (s.full ?? s.repo)?.toLowerCase();
/** One story: its repository (any letter case) and issue. `key` is the whole name; `cut` the start that a log line keeps. */
const idOf = (s: Story): { key: string; cut: string } | undefined => {
  const r = repoOf(s);
  if (r === undefined || s.issue === undefined) return undefined;
  return { key: `${r}#${s.issue}`, cut: `${r.slice(0, REPO_CUT)}#${s.issue}` };
};
/** A log line whose repository may have been cut: it cannot be told from another repository that starts the same way. */
const maybeCut = (s: Story): boolean => s.full === undefined && (s.repo?.length ?? 0) >= REPO_CUT;

/** The ledger line: the log line plus the whole repository name. */
function ledgerLine(e: LogEntry, at: Date): string {
  const o = JSON.parse(logLine(e, at)) as Record<string, unknown>;
  if (e.repo !== undefined) o.rk = e.repo.slice(0, FULL_REPO_CUT);
  return JSON.stringify(o);
}

/** Appends lines (each with no line end) to the file. A cut last line is closed first. */
function appendLines(file: string, lines: readonly string[]): void {
  if (!lines.length) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${endsMidLine(file) ? "\n" : ""}${lines.join("\n")}\n`, { mode: 0o600 });
}

/** Drops the lines older than `keepMs` once the file is over `pruneBytes`; a line that does not parse stays. Called under the lock. */
function prune(file: string, now: Date, o: LedgerOptions): void {
  try {
    if (statSync(file).size <= (o.pruneBytes ?? PRUNE_BYTES)) return;
    const from = now.getTime() - (o.keepMs ?? KEEP_MS);
    const kept = readFileSync(file, "utf8").split("\n").filter((l) => {
      if (l === "") return false;
      const s = parseStory(l);
      return s === undefined || s.at >= from;
    });
    writeAtomic(file, kept.length ? `${kept.join("\n")}\n` : "");
  } catch {
    // no file yet, or the rewrite failed: the old file stays as it was
  }
}

/** A line to write to the ledger: the story and the time it was made. */
export interface LedgerItem {
  e: LogEntry;
  at: Date;
}

/**
 * Appends lines to the ledger under ONE lock (one wait for the whole batch). Never throws; true when every line is on disk.
 */
export function appendStoryLines(items: readonly LedgerItem[], o: LedgerOptions = {}): boolean {
  if (!items.length) return true;
  const ledger = o.ledger ?? storyLedgerFile();
  try {
    mkdirSync(dirname(ledger), { recursive: true });
    const lock = lockOf(ledger);
    if (!acquireLock(lock, o.waitMs ?? APPEND_WAIT_MS)) return false;
    try {
      const newest = new Date(Math.max(...items.map((i) => i.at.getTime())));
      prune(ledger, o.now ?? newest, o);
      appendLines(ledger, items.map((i) => ledgerLine(i.e, i.at)));
      return true;
    } finally {
      releaseLock(lock);
    }
  } catch {
    return false;
  }
}

/** Appends one line to the ledger. Never throws; true when the line is on disk. */
export function appendStoryLine(e: LogEntry, at: Date, o: LedgerOptions = {}): boolean {
  return appendStoryLines([{ e, at }], o);
}

/**
 * Writes the line of a made story to the ledger and to the monitor log (the log is for people to read). Never throws. True when the
 * ledger has the line; when it does not, the caller keeps the story in its fault record (owed) and writes the line at a later check.
 */
export function recordStoryMade(e: LogEntry, o: LedgerOptions & { at?: Date; logFile?: string; onError?: (m: string) => void } = {}): boolean {
  const at = o.at ?? new Date();
  const ok = appendStoryLine(e, at, o);
  if (!ok) o.onError?.("the story count file monitor-stories.jsonl could not be written now");
  writeLog(e, { now: at, ...(o.logFile ? { file: o.logFile } : {}), ...(o.onError ? { onError: o.onError } : {}) });
  return ok;
}

export interface SettleOptions extends LedgerOptions {
  /** The log files to import from (default: the monitor's own). */
  files?: string[];
}

/** The lines of `logs` that the ledger lacks, one per story. Undefined when the ledger cannot be read. */
function missingIn(ledger: string, logs: readonly Story[]): string[] | undefined {
  const led = readStories(ledger);
  if (led.state === "error") return undefined;
  const have = new Set<string>();
  for (const s of led.state === "ok" ? led.stories : []) {
    const id = idOf(s);
    if (id) have.add(id.key);
  }
  const out: string[] = [];
  for (const s of logs) {
    const id = idOf(s);
    if (!id || have.has(id.key) || (maybeCut(s) && have.has(id.cut))) continue;
    have.add(id.key);
    out.push(s.line);
  }
  return out;
}

/**
 * Imports into the ledger the `story-made` lines of the logs that it lacks (stories of an older version, or after a rollback), with their
 * own times and repositories. Idempotent. The ledger is read again under the lock, so two writers do not import one line twice. Never
 * throws; true when nothing is left to write.
 */
export function settleStories(o: SettleOptions = {}): boolean {
  try {
    const ledger = o.ledger ?? storyLedgerFile();
    const from = (o.now ?? new Date()).getTime() - (o.keepMs ?? KEEP_MS);
    const logs: Story[] = [];
    for (const file of o.files ?? [olderLogFile(), logFile()]) {
      const r = readStories(file);
      if (r.state === "ok") logs.push(...r.stories.filter((s) => s.at >= from));
    }
    if (!logs.length) return true;
    const first = missingIn(ledger, logs);
    if (first === undefined) return false;
    if (!first.length) return true;
    mkdirSync(dirname(ledger), { recursive: true });
    const lock = lockOf(ledger);
    if (!acquireLock(lock, o.waitMs ?? SETTLE_WAIT_MS)) return false;
    try {
      const again = missingIn(ledger, logs);
      if (again === undefined) return false;
      prune(ledger, o.now ?? new Date(), o);
      appendLines(ledger, again);
      return true;
    } finally {
      releaseLock(lock);
    }
  } catch {
    return false;
  }
}

/** A note as a story: its repository is the whole name. */
const noteStory = (n: StoryNote): Story => ({ at: Date.parse(n.at), line: "", detector: n.detector, repo: n.repo, full: n.repo, issue: n.issue });

export interface CountOptions {
  detector?: string;
  files?: string[];
  ledger?: string;
  /** Stories the fault records still owe the ledger: they count whether or not a log has them. */
  extra?: readonly StoryNote[];
}

/**
 * How many stories at or after `from` were made (of one detector when `detector` is given), one story once: the ledger, the owed stories
 * and the log files are counted together, by repository (any letter case) and issue. An unreadable log file or line counts nothing; a ledger
 * that exists but cannot be read gives Infinity, so the limit is used up (fail closed). Never throws. (#1804, #1844)
 */
export function countStoriesMade(from: Date, o: CountOptions = {}): number {
  const since = from.getTime();
  const ledger = o.ledger ?? storyLedgerFile();
  const led = readStories(ledger);
  if (led.state === "error") return Number.POSITIVE_INFINITY;
  const trusted: Story[] = [...(led.state === "ok" ? led.stories : []), ...(o.extra ?? []).map(noteStory)];
  const wanted = (s: Story): boolean => s.at >= since && (o.detector === undefined || s.detector === o.detector);
  const seen = new Set<string>();
  let row = 0;
  trusted.forEach((s) => {
    if (!wanted(s)) return;
    const id = idOf(s);
    seen.add(id ? id.key : `row:${row++}`);
  });
  for (const file of o.files ?? [olderLogFile(), logFile()]) {
    const r = readStories(file);
    if (r.state !== "ok") continue;
    for (const s of r.stories) {
      if (!wanted(s)) continue;
      const id = idOf(s);
      if (!id || maybeCut(s)) seen.add(`log:${row++}`); // a cut name may be another repository: counted again
      else seen.add(id.key);
    }
  }
  return seen.size;
}

/**
 * Is the story of this repository and issue in the ledger: a line with this id, or a line of the same repository (any letter case) and
 * issue. The logs and the fault records are not asked: a log line may rotate away. False for an unreadable ledger. Never throws.
 */
export function storyCounted(q: { repo: string; issue: number; id: string }, o: { ledger?: string } = {}): boolean {
  const r = readStories(o.ledger ?? storyLedgerFile());
  if (r.state !== "ok") return false;
  const repo = q.repo.toLowerCase();
  // An old id `pf-<n>` is the issue number alone, the same in every repository: it names a story only together with its repository.
  const oldId = (id: string | undefined): boolean => id !== undefined && /^pf-\d+$/.test(id);
  return r.stories.some((s) => (s.id === q.id && !oldId(s.id)) || (s.issue === q.issue && repoOf(s) === repo));
}
