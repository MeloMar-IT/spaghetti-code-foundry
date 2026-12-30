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

/** At most this many saved retries are read directly from GitHub at one check. */
export const RETRY_SWEEP_PER_CHECK = 5;
/** An "open and still triggered" answer is not read again for this long. */
export const RETRY_SWEEP_RECHECK_MS = 10 * 60_000;

export interface RetrySweep {
  asks: RetryAsks;
  /** The issues of this check's list: they are decided by the check itself. */
  listed: ReadonlySet<number>;
  trigger: string;
  read: (issue: number) => Promise<unknown>;
  /** Throws when the check was given up. */
  alive: () => void;
  /** Issue → time of an "open and triggered" answer. */
  stillThere: Map<number, number>;
  /** Issue → turn of the last read (also a failed one), so that later entries are not starved. */
  tried: Map<number, number>;
  now: number;
  max?: number;
  /** Called at once for each retry forgotten, so an interrupted sweep still reports it. */
  onForget?: (issue: number, why: "closed" | "untriggered") => void;
}

/** The state and label names of a GitHub answer, or undefined when the answer is not of the expected shape. */
function readView(v: unknown): { open: boolean; names: string[] } | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { state, labels } = v as { state?: unknown; labels?: unknown };
  if (typeof state !== "string" || !Array.isArray(labels)) return undefined;
  const s = state.toUpperCase();
  if (s !== "OPEN" && s !== "CLOSED") return undefined;
  const names: string[] = [];
  for (const l of labels as unknown[]) {
    const name = typeof l === "object" && l !== null ? (l as { name?: unknown }).name : undefined;
    if (typeof name !== "string") return undefined;
    names.push(name);
  }
  return { open: s === "OPEN", names };
}

/**
 * Saved retries of issues that are not in this check's list: each is read from GitHub directly (a bounded number per check,
 * the least recently read first). It is forgotten only when the answer is well formed and says the issue is closed or has
 * lost the trigger label. A failed, malformed or unknown answer keeps it.
 */
export async function sweepRetryAsks(o: RetrySweep): Promise<{ issue: number; why: "closed" | "untriggered" }[]> {
  const done: { issue: number; why: "closed" | "untriggered" }[] = [];
  if (o.asks.unavailable) return done;
  const issues = o.asks.issues();
  const have = new Set(issues);
  for (const [n, at] of o.stillThere) if (!have.has(n) || o.now - at >= RETRY_SWEEP_RECHECK_MS) o.stillThere.delete(n);
  for (const n of [...o.tried.keys()]) if (!have.has(n)) o.tried.delete(n);
  let turn = 0;
  for (const t of o.tried.values()) turn = Math.max(turn, t);
  const todo = issues
    .filter((n) => !o.listed.has(n) && !o.stillThere.has(n))
    .sort((a, b) => (o.tried.get(a) ?? 0) - (o.tried.get(b) ?? 0) || a - b)
    .slice(0, o.max ?? RETRY_SWEEP_PER_CHECK);
  for (const n of todo) {
    o.alive();
    let raw: unknown;
    try {
      raw = await o.read(n);
    } catch {
      raw = undefined; // not read: kept, and tried again later (after the others)
    }
    o.alive();
    o.tried.set(n, ++turn);
    const view = readView(raw);
    if (!view) continue;
    const why = !view.open ? "closed" : view.names.includes(o.trigger) ? undefined : "untriggered";
    if (!why) {
      o.stillThere.set(n, o.now);
      continue;
    }
    o.asks.forget(n);
    done.push({ issue: n, why });
    o.onForget?.(n, why);
  }
  return done;
}

export type RetryLabels = "withdrawn" | "failed-back" | "kept";

/**
 * What the state and labels of an issue say about its saved retry. "withdrawn": closed, no trigger label, or a status label
 * other than the waiting or failed one. "failed-back": only the failed label (maybe with the waiting one) is on it; a person
 * and an older watcher look the same, so this is no proof of withdrawal. "kept": nothing speaks against the retry.
 */
export function retryLabelsSay(o: { open: boolean; labels: readonly string[]; trigger: string; status: readonly string[]; waiting: string; failed: string }): RetryLabels {
  if (!o.open || !o.labels.includes(o.trigger)) return "withdrawn";
  const other = o.labels.filter((l) => o.status.includes(l) && l !== o.waiting);
  if (other.length === 0) return "kept";
  return other.every((l) => l === o.failed) ? "failed-back" : "withdrawn";
}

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

  /** The time the retry of this issue was saved. */
  askedAt(issue: number): string | undefined {
    this.ensure();
    return this.asks.get(issue)?.at;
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

  /**
   * Forgets the retry of this issue. No write without an entry. A failed save is reported in `problem`; the memory still
   * forgets, and the forgetting stays pending: `flush()` (or any later successful write) writes it.
   */
  forget(issue: number): void {
    this.ensure();
    if (this.blocked || !this.asks.has(issue)) return;
    const next = new Map(this.asks);
    next.delete(issue);
    this.commit(next, true);
  }

  /** Writes a forgetting whose write failed. True when nothing is pending or the write worked. Never throws; no write while unavailable. */
  flush(): boolean {
    this.ensure();
    if (this.blocked || !this.unsaved) return true;
    return this.commit(new Map(this.asks), true);
  }

  /** The issues with a saved retry, lowest first (none while the file is unavailable). */
  issues(): number[] {
    this.ensure();
    return this.blocked ? [] : [...this.asks.keys()].sort((a, b) => a - b);
  }

  private unsaved = false;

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
      if (takeAnyway) {
        this.asks = next;
        this.unsaved = true;
      }
      return false;
    }
    this.problem = undefined;
    this.unsaved = false;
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
