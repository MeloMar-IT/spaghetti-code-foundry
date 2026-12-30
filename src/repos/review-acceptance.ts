import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { z } from "zod";
import { RepoError } from "../auth/repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import {
  DEFAULT_ACCEPTANCE, PROTECTED_KINDS, REVIEW_KINDS, RUN_FILE, kindRates, type AcceptanceRunFile, type AcceptanceSettings, type KindCounts, type KindRow, type ObservedOutcome, type ReviewKind,
} from "../review/acceptance.js";
import { runDriverHolder, withRunStateLock } from "../engine/run-driver.js";
import { standingKeyOfName } from "./standing-decisions.js";

/**
 * Which kinds of pr-review line comments people act on (#1737), per repository. tools/pr-review runs in a sandbox that cannot reach
 * the data folder, so it writes `acceptance.json` into its run folder; the server folds that file into `review-acceptance.json` when
 * the run ends (and again at start-up for a fold that failed). The runner gives a run the kinds to leave out as $FACTORY_REVIEW_DROP_KINDS.
 */
export const MAX_REVIEWS = 2000;
export const MAX_THREADS = 5000;
const MAX_RUN_FILE = 1_000_000;
/** How long a fold waits for the run's state lock; it is held only for moments. */
const STATE_LOCK_WAIT_MS = 1_000;

const KindSchema = z.enum(REVIEW_KINDS);
const SettingsSchema = z.object({ drop: z.boolean(), minRate: z.number().int().min(1).max(100), minComments: z.number().int().min(5).max(1000) });
const ThreadSchema = z.object({ kind: KindSchema, outcome: z.enum(["accepted", "rejected"]), pr: z.number().int(), startedAt: z.string().max(40) });
// a record keyed by the kinds, with any of them left out (an enum-keyed zod record needs every key)
const PostedSchema = z.record(z.string().max(20), z.number().int().min(0).max(1000)).refine((r) => Object.keys(r).every((k) => KindSchema.safeParse(k).success));
const ReviewSchema = z.object({ posted: PostedSchema, startedAt: z.string().max(40) });
// not strict: a field a later version adds must not stop this one
const EntrySchema = z.object({
  settings: SettingsSchema.optional(),
  watermark: z.string().max(40).optional(),
  reviews: z.record(z.string().max(80), ReviewSchema),
  threads: z.record(z.string().max(200), ThreadSchema),
}).passthrough();
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().max(200), EntrySchema) });
export type AcceptanceEntry = z.infer<typeof EntrySchema>;

export const reviewAcceptancePath = (): string => join(dataHome(), "review-acceptance.json");

const emptyEntry = (): AcceptanceEntry => ({ reviews: {}, threads: {} });
const emptyFile = () => ({ version: 1 as const, repos: {} as Record<string, AcceptanceEntry> });

/** The data of one repository (empty when there is none). Throws StoreError when the file is broken. */
export function readAcceptance(key: string): AcceptanceEntry {
  const file = readJsonFile(reviewAcceptancePath(), FileSchema, emptyFile());
  return Object.hasOwn(file.repos, key) ? (file.repos[key] ?? emptyEntry()) : emptyEntry();
}

// ---- the fold of a run file ----

// `at`: when this outcome was observed (a resumed resolution keeps its own time, not the start of the run)
const OutcomeSchema = z.object({ thread: z.string().regex(/^[A-Za-z0-9_=-]{1,200}$/), kind: KindSchema, outcome: z.enum(["accepted", "rejected"]), at: z.string().max(40).optional() });
const HeadSchema = z.string().regex(/^[0-9a-f]{40}$/);
const RunFileSchema = z.object({
  version: z.literal(1),
  pr: z.number().int().min(1).max(999_999_999),
  head: HeadSchema,
  startedAt: z.string().max(40).refine((s) => Number.isFinite(Date.parse(s))),
  posted: PostedSchema,
  outcomes: z.array(OutcomeSchema).max(1000),
  folded: z.boolean(),
});
// The receipts of tools/pr-review (written by the sandboxed step, so untrusted): only the fields the accounting needs; others are ignored.
const PrFileSchema = z.object({ number: z.number().int().min(1).max(999_999_999), head: HeadSchema }).passthrough();
const PostedReceiptSchema = z.object({ head: HeadSchema, kinds: PostedSchema.optional() }).passthrough();
const ResolvedReceiptSchema = z.object({ head: HeadSchema, outcomes: z.array(OutcomeSchema).max(1000).optional() }).passthrough();

/**
 * The text of a run file, read without following a link and without blocking on a pipe: the run folder is written by the sandboxed step,
 * so the file is opened with O_NOFOLLOW, checked as a regular file with fstat, and read at most MAX_RUN_FILE bytes. undefined when not so.
 */
function readRunFileSafely(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_RUN_FILE) return undefined;
    const buf = Buffer.alloc(st.size); // never more than the size that was checked
    return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A run folder file read safely and checked: undefined when it is missing, linked, too large, not JSON or not of this shape. */
function readChecked<T>(file: string, schema: z.ZodType<T>): T | undefined {
  const raw = readRunFileSafely(file);
  if (raw === undefined) return undefined;
  try {
    const p = schema.safeParse(JSON.parse(raw));
    return p.success ? p.data : undefined;
  } catch {
    return undefined;
  }
}

const sameKinds = (a: Readonly<Record<string, number | undefined>>, b: Readonly<Record<string, number | undefined>>): boolean => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

type RunFile = z.infer<typeof RunFileSchema>;
export type ReconciledRun = { kind: "none" } | { kind: "invalid" } | { kind: "ok"; run: RunFile; changed: boolean };

/**
 * The accounting of a run folder as it should be folded (#2016): the run file, brought up to date from the receipts of the step
 * (posted.json: the kinds posted; resolved.json: the comments resolved as fixed) when they are for the head of pr.json. This rebuilds
 * the counts of a run whose acceptance.json could not be written, or is older than its receipts. Reads only; writes nothing.
 * "invalid": a run file is there but cannot be used (not valid, linked, too large): it is left alone, with no merge. "none": nothing to fold.
 * `changed`: the merge added something, so the result is `folded: false`.
 */
export function reconcileRunFile(runDir: string, startedAt?: string): ReconciledRun {
  const file = join(runDir, RUN_FILE);
  let present = true;
  try {
    lstatSync(file);
  } catch {
    present = false;
  }
  let old: RunFile | undefined;
  if (present) {
    old = readChecked(file, RunFileSchema);
    if (!old) return { kind: "invalid" };
  }
  const pr = readChecked(join(runDir, "pr.json"), PrFileSchema);
  const posted = pr ? readChecked(join(runDir, "posted.json"), PostedReceiptSchema) : undefined;
  const resolved = pr ? readChecked(join(runDir, "resolved.json"), ResolvedReceiptSchema) : undefined;
  const kinds = posted && posted.head === pr?.head ? posted.kinds : undefined;
  const fixed = resolved && resolved.head === pr?.head ? resolved.outcomes : undefined;
  if (!pr || (old && old.head !== pr.head) || (!kinds && !fixed?.length)) return old ? { kind: "ok", run: old, changed: false } : { kind: "none" };
  let base: RunFile;
  if (old) {
    base = old;
  } else {
    let at = startedAt;
    if (at === undefined || !Number.isFinite(Date.parse(at))) {
      try {
        at = statSync(join(runDir, "pr.json")).mtime.toISOString();
      } catch {
        return { kind: "none" };
      }
    }
    base = { version: 1, pr: pr.number, head: pr.head, startedAt: at, posted: {}, outcomes: [], folded: false };
  }
  let changed = !old && ((kinds !== undefined && Object.keys(kinds).length > 0) || (fixed?.length ?? 0) > 0);
  let nextPosted = base.posted;
  if (kinds && !sameKinds(kinds, base.posted)) {
    nextPosted = kinds;
    changed = true;
  }
  const list = new Map(base.outcomes.map((o) => [o.thread, o]));
  for (const o of fixed ?? []) {
    const had = list.get(o.thread);
    if (had && had.kind === o.kind && had.outcome === o.outcome) continue;
    list.set(o.thread, { thread: o.thread, kind: o.kind, outcome: o.outcome, at: o.at ?? base.startedAt });
    changed = true;
  }
  if (!changed) return old ? { kind: "ok", run: old, changed: false } : { kind: "none" };
  const merged: RunFile = { ...base, posted: nextPosted, outcomes: [...list.values()].slice(0, 1000), folded: false };
  return { kind: "ok", run: merged, changed: true };
}

/** Is this run folder's accounting still waiting for its fold (a run file not folded, or receipts it does not have yet)? Start-up reads a whole run only when it is pending. */
export function hasPendingFold(runDir: string): boolean {
  try {
    const r = reconcileRunFile(runDir);
    return r.kind === "ok" && !r.run.folded;
  } catch {
    return false;
  }
}

/** Keeps the newest `cap` entries by their time. Gives the latest time of the entries it dropped. */
export function trimOldest<T>(record: Record<string, T>, cap: number, at: (v: T) => string): { kept: Record<string, T>; evictedAt?: string } {
  const keys = Object.keys(record);
  if (keys.length <= cap) return { kept: record };
  const sorted = keys.sort((a, b) => {
    const x = at(record[a]!);
    const y = at(record[b]!);
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
  const drop = sorted.slice(0, keys.length - cap);
  const kept: Record<string, T> = {};
  for (const k of sorted.slice(keys.length - cap)) kept[k] = record[k]!;
  return { kept, evictedAt: at(record[drop[drop.length - 1]!]!) };
}

/** Adds one run file to the entry of a repository. Pure: the same file twice gives the same entry; an older observation never replaces a newer one. */
export function applyRunFile(entry: AcceptanceEntry, run: z.infer<typeof RunFileSchema>): AcceptanceEntry {
  let watermark = entry.watermark;
  const fresh = (t: string): boolean => watermark === undefined || t > watermark;
  const reviews = { ...entry.reviews };
  const id = `${run.pr}:${run.head}`;
  // a run that posted no line comment (it found a review already there, or posted none) must not shadow the run that did
  if (Object.keys(run.posted).length > 0 && (!Object.hasOwn(reviews, id) || reviews[id]?.startedAt === run.startedAt) && fresh(run.startedAt)) reviews[id] = { posted: run.posted, startedAt: run.startedAt };
  const r = trimOldest(reviews, MAX_REVIEWS, (v) => v.startedAt);
  const t = foldThreads(entry, run.pr, run.outcomes, run.startedAt);
  for (const e of [r.evictedAt, t.evictedAt]) if (e !== undefined && (watermark === undefined || e > watermark)) watermark = e;
  return { ...entry, reviews: r.kept, threads: t.threads, ...(watermark === undefined ? {} : { watermark }) };
}

/**
 * The threads of an entry with these outcomes added (at most MAX_THREADS kept). An outcome older than the watermark, or older than
 * the one already there, changes nothing. `fallbackAt`: the time of an outcome that has none.
 */
function foldThreads(entry: AcceptanceEntry, pr: number, outcomes: readonly ObservedOutcome[], fallbackAt: string): { threads: AcceptanceEntry["threads"]; evictedAt?: string } {
  const watermark = entry.watermark;
  const threads = { ...entry.threads };
  for (const o of outcomes) {
    const at = o.at ?? fallbackAt;
    const old = Object.hasOwn(threads, o.thread) ? threads[o.thread] : undefined;
    if ((watermark !== undefined && at <= watermark) || (old && old.startedAt > at)) continue;
    threads[o.thread] = { kind: o.kind, outcome: o.outcome, pr, startedAt: at };
  }
  const t = trimOldest(threads, MAX_THREADS, (v) => v.startedAt);
  return { threads: t.kept, ...(t.evictedAt === undefined ? {} : { evictedAt: t.evictedAt }) };
}

/** Adds outcomes the watcher's sweep read (no run file) to the entry of a repository. Pure: the same outcomes twice give the same entry. */
export function applyOutcomes(entry: AcceptanceEntry, pr: number, outcomes: readonly ObservedOutcome[], at: string): AcceptanceEntry {
  const t = foldThreads(entry, pr, outcomes, at);
  const watermark = t.evictedAt !== undefined && (entry.watermark === undefined || t.evictedAt > entry.watermark) ? t.evictedAt : entry.watermark;
  return { ...entry, threads: t.threads, ...(watermark === undefined ? {} : { watermark }) };
}

/**
 * Folds outcomes the watcher read from GitHub into the data file of a repository. Never throws: an unknown repository or no outcomes
 * is "skipped"; a failed read or write (lock, disk, broken file) leaves the file as it was and says "pending".
 */
export function foldObservedOutcomes(githubRepo: string | undefined, pr: number, outcomes: readonly ObservedOutcome[], at: string, log: (m: string) => void = () => undefined): FoldResult {
  try {
    const key = standingKeyOfName(githubRepo);
    if (!key || outcomes.length === 0) return "skipped";
    withAuthLock(() => {
      const data = readJsonFile(reviewAcceptancePath(), FileSchema, emptyFile());
      const current = Object.hasOwn(data.repos, key) ? (data.repos[key] ?? emptyEntry()) : emptyEntry();
      writeJsonFile(reviewAcceptancePath(), { ...data, version: 1, repos: { ...data.repos, [key]: applyOutcomes(current, pr, outcomes, at) } });
    });
    return "folded";
  } catch (e) {
    log(`[review-acceptance] could not fold the feedback of #${pr}: ${e instanceof Error ? e.message : String(e)}`);
    return "pending";
  }
}

export interface FinishedRun { flow: string; githubRepo: string | undefined; runDir: string; startedAt?: string }
export type FoldResult = "folded" | "skipped" | "pending";

/**
 * Folds the run file of a finished pr-review run into the data file. Never throws: a file that is missing, linked, too large or not
 * valid changes nothing ("skipped"); a failed write (lock, disk) leaves the run file `folded: false` and says "pending" (retried at start-up).
 *
 * The run's state lock is held from the read of the run file to its mark: a resume takes that lock before it starts (and waits for it), so
 * it cannot write new accounting in between. A run that another process drives already is left "pending".
 */
export function foldAcceptanceRun(run: FinishedRun, log: (m: string) => void = () => undefined): FoldResult {
  try {
    if (run.flow !== "pr-review" || !hasPendingFold(run.runDir)) return "skipped";
    return withRunStateLock(
      run.runDir,
      () => {
        if (runDriverHolder(run.runDir) !== undefined) return "pending";
        return foldLocked(run, log);
      },
      STATE_LOCK_WAIT_MS,
    );
  } catch (e) {
    log(`[review-acceptance] ${run.runDir}: ${e instanceof Error ? e.message : String(e)}; it is tried again at the next start`);
    return "pending";
  }
}

/** The fold itself. Only inside the run's state lock, with no driver on the run. */
function foldLocked(run: FinishedRun, log: (m: string) => void): FoldResult {
  try {
    const key = standingKeyOfName(run.githubRepo);
    if (!key) return "skipped";
    const file = join(run.runDir, RUN_FILE);
    // the run file, brought up to date from the receipts (a run file that could not be written, or is older than them)
    const rec = reconcileRunFile(run.runDir, run.startedAt);
    if (rec.kind === "invalid") {
      log(`[review-acceptance] ${run.runDir}: the run file is not valid`);
      return "skipped";
    }
    if (rec.kind === "none" || rec.run.folded) return "skipped";
    const parsed = { data: rec.run };
    try {
      withAuthLock(() => {
        const data = readJsonFile(reviewAcceptancePath(), FileSchema, emptyFile());
        const current = Object.hasOwn(data.repos, key) ? (data.repos[key] ?? emptyEntry()) : emptyEntry();
        writeJsonFile(reviewAcceptancePath(), { ...data, version: 1, repos: { ...data.repos, [key]: applyRunFile(current, parsed.data) } });
      });
    } catch (e) {
      log(`[review-acceptance] could not fold ${run.runDir}: ${e instanceof Error ? e.message : String(e)}; it is tried again at the next start`);
      return "pending";
    }
    const done: AcceptanceRunFile = { ...parsed.data, folded: true };
    // The run folder is writable by the sandboxed step: the temporary file is a new name, created exclusively ("wx" does not follow a link), then renamed.
    const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(done), { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      // folded already: a second fold of the same file gives the same counts
      rmSync(tmp, { force: true });
    }
    return "folded";
  } catch (e) {
    log(`[review-acceptance] ${run.runDir}: ${e instanceof Error ? e.message : String(e)}`);
    return "skipped";
  }
}

/** The posted receipt of a run folder for this head, read safely and checked; undefined when missing, linked or not valid (#2016). */
export function readPostedReceipt(runDir: string, head: string): z.infer<typeof PostedReceiptSchema> | undefined {
  const r = readChecked(join(runDir, "posted.json"), PostedReceiptSchema);
  return r && r.head === head ? r : undefined;
}

/**
 * Writes the posted kinds into the receipt, keeping its other fields. A new temporary name (created exclusively) is renamed over the
 * receipt, so a failed write leaves the earlier receipt as it was. true when written.
 */
export function writePostedKinds(runDir: string, receipt: z.infer<typeof PostedReceiptSchema>, kinds: Record<string, number>): boolean {
  const file = join(runDir, "posted.json");
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ ...receipt, kinds }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}

/** A run as the run index knows it: enough to look for a pending file without reading its run.json. */
export interface RunRef { flow: string; runDir: string; dirName: string }
export interface RecoverOptions {
  /** The whole run; read only for a run whose file is pending. */
  load: (dirName: string) => { githubRepo: string | undefined; runDir: string; startedAt?: string } | undefined;
  /** An active or queued run: its own end folds it. */
  busy?: (dirName: string) => boolean;
  /** True ends the recovery (the server closes). */
  stopped?: () => boolean;
  log?: (m: string) => void;
}
const RECOVER_BATCH = 50;

/**
 * At start-up: folds the run files that are still pending, however old the run is. Gives the event loop a turn after every batch of runs
 * looked at and after every fold, so a long history does not hold up the server. A run that cannot be read is logged and passed over.
 */
export async function recoverPendingFolds(runs: readonly RunRef[], o: RecoverOptions): Promise<number> {
  let folded = 0;
  let looked = 0;
  for (const r of runs) {
    if (r.flow !== "pr-review") continue;
    if (++looked % RECOVER_BATCH === 0) await nextTurn();
    if (o.stopped?.()) return folded;
    try {
      if (o.busy?.(r.dirName) || !hasPendingFold(r.runDir)) continue;
      const run = o.load(r.dirName);
      if (run && foldAcceptanceRun({ flow: r.flow, ...run }, o.log) === "folded") folded++;
    } catch (e) {
      o.log?.(`[review-acceptance] ${r.dirName}: ${e instanceof Error ? e.message : String(e)}`);
    }
    await nextTurn();
  }
  return folded;
}

// ---- the view and the settings ----

export const settingsOf = (e: AcceptanceEntry): AcceptanceSettings => e.settings ?? DEFAULT_ACCEPTANCE;

/** The rows of a repository, one per kind. */
export function rowsOf(e: AcceptanceEntry): KindRow[] {
  const counts: Partial<Record<ReviewKind, KindCounts>> = {};
  const at = (k: ReviewKind): KindCounts => (counts[k] ??= { posted: 0, accepted: 0, rejected: 0 });
  for (const r of Object.values(e.reviews)) for (const k of REVIEW_KINDS) at(k).posted += r.posted[k] ?? 0;
  for (const t of Object.values(e.threads)) at(t.kind)[t.outcome]++;
  return kindRates(counts, settingsOf(e));
}

/** The answer of the routes. */
export function acceptanceView(key: string, e: AcceptanceEntry) {
  return { repository: key, settings: settingsOf(e), protectedKinds: [...PROTECTED_KINDS], kinds: rowsOf(e) };
}

const bad = (message: string): RepoError => new RepoError("bad-settings", message);

/** Checks the PUT body `{ drop, minRate?, minComments? }` and gives the new settings; a key left out keeps its value. */
export function checkAcceptanceSettings(body: unknown, current: AcceptanceSettings): AcceptanceSettings {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad("the body is { drop, minRate?, minComments? }");
  for (const k of Object.keys(body)) if (k !== "drop" && k !== "minRate" && k !== "minComments") throw bad(`unknown key "${k.slice(0, 40)}"`);
  const b = body as { drop?: unknown; minRate?: unknown; minComments?: unknown };
  if (typeof b.drop !== "boolean") throw bad("drop is true or false");
  const whole = (v: unknown, name: string, min: number, max: number, old: number): number => {
    if (v === undefined) return old;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(`${name} is a whole number from ${min} to ${max}`);
    return v;
  };
  return { drop: b.drop, minRate: whole(b.minRate, "minRate", 1, 100, current.minRate), minComments: whole(b.minComments, "minComments", 5, 1000, current.minComments) };
}

/** Replaces the settings of one repository. Takes the lock itself; throws when the file is broken. */
export function writeAcceptanceSettings(key: string, settings: AcceptanceSettings): void {
  withAuthLock(() => {
    const data = readJsonFile(reviewAcceptancePath(), FileSchema, emptyFile());
    const old = Object.hasOwn(data.repos, key) ? (data.repos[key] ?? emptyEntry()) : emptyEntry();
    writeJsonFile(reviewAcceptancePath(), { ...data, version: 1, repos: { ...data.repos, [key]: { ...old, settings } } });
  });
}

export const acceptanceAuditDetail = (s: AcceptanceSettings): string =>
  `review comment kinds: ${s.drop ? `drop below ${s.minRate}% after ${s.minComments} decided` : "dropping off"}`;

/**
 * `FACTORY_REVIEW_DROP_KINDS` of a run: a JSON list of the kinds this repository no longer gets. "" when there are none, dropping is off,
 * the repository is unknown or the file cannot be read (fail open: everything is posted).
 */
export function reviewDropEnv(githubRepo: string | undefined, read: (key: string) => AcceptanceEntry = readAcceptance): string {
  try {
    const key = standingKeyOfName(githubRepo);
    if (!key) return "";
    const dropped = rowsOf(read(key)).filter((r) => r.dropped).map((r) => r.kind);
    return dropped.length ? JSON.stringify(dropped) : "";
  } catch {
    return "";
  }
}
