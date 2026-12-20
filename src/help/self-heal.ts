import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { authLockHeld, dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import type { RunSummary } from "../engine/state.js";

/**
 * The record of self-healing of Ask Foundry (`help.self_heal`): which failures were looked into, the daily spending limit
 * and the question of a failed run. The model's side is `self-heal-answer.ts`, the poller `server/help-self-heal.ts`.
 * The status comment reads this module, so it imports nothing of Ask Foundry.
 */

/** The same error is not looked into again for this long; older entries are reduced to their key. */
export const HEAL_KEEP_DAYS = 30;
/** A full file refuses new claims: dropping a key would give a failure a new try. */
export const ENTRIES_MAX = 5000;
export const KEYS_MAX = 50_000;

export const HEAL_RESULTS = ["asked", "nothing-found", "daily-limit", "looked-into-before", "failed"] as const;
export type HealResult = (typeof HEAL_RESULTS)[number];
export const HEAL_WORDS: Record<HealResult, string> = {
  asked: "asked the owner",
  "nothing-found": "nothing found to change",
  "daily-limit": "daily limit reached",
  "looked-into-before": "looked into before",
  failed: "the investigation failed",
};
/** The results that count for the same-error rule: an investigation of the error was started. */
const INVESTIGATED: readonly string[] = ["asked", "nothing-found", "failed", "running"];

const QuestionSchema = z.object({ lead: z.string().max(600), block: z.string().max(4000) }).strict();
export type HealQuestion = z.infer<typeof QuestionSchema>;

const EntrySchema = z
  .object({
    key: z.string().max(400),
    run: z.string().max(200),
    step: z.string().max(200),
    /** SHA-256 of the fingerprint of the error. */
    fingerprint: z.string().max(64),
    at: z.iso.datetime(),
    result: z.enum([...HEAL_RESULTS, "running"]),
    costUsd: z.number().min(0),
    reservedUsd: z.number().min(0).optional(),
    /** When its last paid model call was made or ended: the day its cost counts on (else the day of `at`). */
    spentAt: z.iso.datetime().optional(),
    cause: z.string().max(600).optional(),
    confirmed: z.boolean().optional(),
    question: QuestionSchema.optional(),
    /** The audit line of the result was written. */
    audited: z.boolean().optional(),
  })
  .strict();
export type HealEntry = z.infer<typeof EntrySchema>;

const FileSchema = z
  .object({
    version: z.literal(1),
    /** Failures that ended before this are not looked into: the time self-healing was switched on. */
    since: z.iso.datetime().optional(),
    entries: z.array(EntrySchema),
    done: z.array(z.string().max(400)),
  })
  .strict();
export type HealFile = z.infer<typeof FileSchema>;

export const healPath = (): string => join(dataHome(), "help-self-heal.json");
export const healKey = (runId: string, step: string): string => `${runId}|${step}`;

/** The stored record. A missing file is empty; one that cannot be read or has the wrong form is a `StoreError`. */
export const readStore = (): HealFile => readJsonFile<HealFile>(healPath(), FileSchema, { version: 1, entries: [], done: [] });

/** The entries for showing only: none when the file cannot be read. */
export function readHeal(): HealEntry[] {
  try {
    return readStore().entries;
  } catch {
    return [];
  }
}

/** Reads, changes and writes under one lock. `fn` returns the new file (or nothing) and the answer. Throws when it cannot. */
function mutate<T>(fn: (file: HealFile) => [HealFile | undefined, T]): T {
  return withAuthLock(() => mutateLocked(fn));
}

/** `mutate` for a caller that already holds the lock. */
function mutateLocked<T>(fn: (file: HealFile) => [HealFile | undefined, T]): T {
  const [next, out] = fn(readStore());
  if (next) writeJsonFile(healPath(), next);
  return out;
}

const dayOf = (iso: string): string => iso.slice(0, 10);
/** A running investigation always counts for today; a finished one for the day of its last model call. */
const counts = (e: HealEntry, day: string): boolean => e.result === "running" || dayOf(e.spentAt ?? e.at) === day;

/** The id of the one try of a failure in its audit line: the same for the same entry, also after a restart. */
export const healAttemptId = (e: Pick<HealEntry, "key" | "at">): string => createHash("sha256").update(`${e.key}|${e.at}`).digest("hex").slice(0, 16);

/**
 * What self-healing has spent on the day of `now`, for people's questions: the cost of the finished entries whose last
 * model call was on that day and, of a running investigation, what it has spent and what its model call in progress may
 * cost. A reservation not yet used does not count: questions go first.
 */
export function healCostToday(entries: readonly HealEntry[], now: Date): number {
  const day = dayOf(now.toISOString());
  return entries.filter((e) => counts(e, day)).reduce((n, e) => n + e.costUsd, 0);
}

/** What self-healing holds of the day of `now`; a running investigation counts its reservation, or its cost when higher. */
export function healSpentToday(entries: readonly HealEntry[], now: Date, exceptKey?: string): number {
  const day = dayOf(now.toISOString());
  return entries
    .filter((e) => counts(e, day) && e.key !== exceptKey)
    .reduce((n, e) => n + (e.result === "running" ? Math.max(e.reservedUsd ?? 0, e.costUsd) : e.costUsd), 0);
}

export interface HealCandidate {
  run: string;
  step: string;
  fingerprint: string;
}
export interface HealLimits {
  perRunUsd: number;
  perDayUsd: number;
  /** What `help.daily_budget_usd` has left after people's questions of today; undefined when it does not apply. */
  helpLeftUsd?: number;
}
export type Claim = "go" | "done" | "looked-into-before" | "daily-limit" | "full";

export const isKnown = (file: HealFile, key: string): boolean => file.done.includes(key) || file.entries.some((e) => e.key === key);

/**
 * The one try of a failure. "go" has reserved the cost and written a running entry; "looked-into-before" and
 * "daily-limit" have recorded that; "done" and "full" have written nothing. Throws when the file cannot be read or written.
 */
export function claimHeal(c: HealCandidate, limits: HealLimits, now: Date): Claim {
  return mutate<Claim>((file) => {
    const key = healKey(c.run, c.step);
    if (isKnown(file, key)) return [undefined, "done"];
    const from = new Date(now.getTime() - HEAL_KEEP_DAYS * 86_400_000).toISOString();
    const old = (e: HealEntry) => e.at < from && e.audited === true;
    const done = [...file.done, ...file.entries.filter(old).map((e) => e.key)];
    const entries = file.entries.filter((e) => !old(e));
    // checked before anything is appended
    if (entries.length >= ENTRIES_MAX || done.length + entries.length >= KEYS_MAX) return [undefined, "full"];
    const fingerprint = createHash("sha256").update(c.fingerprint).digest("hex");
    const spent = healSpentToday(entries, now);
    const before = entries.some((e) => e.fingerprint === fingerprint && e.at >= from && INVESTIGATED.includes(e.result));
    const fits = spent + limits.perRunUsd <= limits.perDayUsd && (limits.helpLeftUsd === undefined || spent + limits.perRunUsd <= limits.helpLeftUsd);
    let claim: "go" | "looked-into-before" | "daily-limit" = "daily-limit";
    if (before) claim = "looked-into-before";
    else if (fits) claim = "go";
    const entry: HealEntry = {
      key,
      run: c.run,
      step: c.step,
      fingerprint,
      at: now.toISOString(),
      result: claim === "go" ? "running" : claim,
      costUsd: 0,
      ...(claim === "go" ? { reservedUsd: limits.perRunUsd } : {}),
    };
    return [{ ...file, entries: [...entries, entry], done }, claim];
  });
}

export interface HealOutcome {
  result: HealResult;
  costUsd: number;
  spentAt?: string;
  cause?: string;
  confirmed?: boolean;
  question?: HealQuestion;
}

/** The result of a claimed failure: the real cost replaces the reservation. */
export function finishHeal(key: string, outcome: HealOutcome): void {
  mutate((file) => {
    const entries = file.entries.map((e) => {
      if (e.key !== key || e.result !== "running") return e;
      const { reservedUsd: _reserved, ...rest } = e;
      return { ...rest, ...outcome };
    });
    return [{ ...file, entries }, undefined];
  });
}

/**
 * Stores the cost so far of a running investigation, with what a call in progress may cost, so questions see it.
 * Throws when it cannot be written. `now` is the time of the call.
 */
export function noteHealSpend(key: string, spentUsd: number, now?: Date): void {
  if (!Number.isFinite(spentUsd) || spentUsd < 0) return;
  mutate((file) => {
    if (!file.entries.some((e) => e.key === key && e.result === "running")) return [undefined, undefined];
    const entries = file.entries.map((e) => (e.key === key && e.result === "running" ? { ...e, costUsd: spentUsd, ...(now ? { spentAt: now.toISOString() } : {}) } : e));
    return [{ ...file, entries }, undefined];
  });
}

/**
 * Entries a stopped server left as running: failed, and the reservation (or a higher stored cost) is taken as their cost.
 * A call of theirs may have gone on past midnight without being stored: the cost counts on the latest day it can be of,
 * which is `maxMs` (the time an investigation may take) after the claim, and never later than `now`.
 */
export function settleRunning(now: Date = new Date(), maxMs = 0): void {
  mutate((file) => {
    if (!file.entries.some((e) => e.result === "running")) return [undefined, undefined];
    const entries = file.entries.map((e) => {
      if (e.result !== "running") return e;
      const { reservedUsd, ...rest } = e;
      const latest = new Date(Math.min(now.getTime(), Date.parse(e.at) + maxMs)).toISOString();
      const spentAt = latest > (e.spentAt ?? e.at) ? latest : e.spentAt;
      return { ...rest, result: "failed" as const, costUsd: Math.max(reservedUsd ?? 0, rest.costUsd), ...(spentAt ? { spentAt } : {}) };
    });
    return [{ ...file, entries }, undefined];
  });
}

/** Marks the audit lines of these entries as written, in one write. Only inside withAuthLock. */
export function markAuditedLocked(keys: readonly string[]): void {
  if (!authLockHeld()) throw new Error("markAuditedLocked must run inside withAuthLock");
  mutateLocked((file) => {
    const due = (e: HealEntry) => keys.includes(e.key) && !e.audited;
    if (!file.entries.some(due)) return [undefined, undefined];
    return [{ ...file, entries: file.entries.map((e) => (due(e) ? { ...e, audited: true } : e)) }, undefined];
  });
}

export function setSince(since: string | undefined): void {
  mutate((file) => {
    const { since: _old, ...rest } = file;
    return [since === undefined ? rest : { ...rest, since }, undefined];
  });
}

/** The question of a failed run: the newest one asked since the run ended. */
export function askedFor(entries: readonly HealEntry[], run: Pick<RunSummary, "runId" | "status" | "finishedAt">): HealQuestion | undefined {
  if (run.status !== "failed") return undefined;
  // the entries are in the order they were claimed: the last match is the newest
  return entries.filter((e) => e.run === run.runId && e.result === "asked" && e.at >= (run.finishedAt ?? "")).at(-1)?.question;
}
