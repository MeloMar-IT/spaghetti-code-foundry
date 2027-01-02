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
    /** Written by one build; only read. It counts as the day of the cost, and moves to the file of the days. */
    spentAt: z.iso.datetime().optional(),
    cause: z.string().max(600).optional(),
    confirmed: z.boolean().optional(),
    question: QuestionSchema.optional(),
    /** The audit line of the result was written. */
    audited: z.boolean().optional(),
  })
  .strict();

const DayCostSchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), usd: z.number().min(0) }).strict();
export type DayCost = z.infer<typeof DayCostSchema>;

/**
 * An entry with what it spent on each day (`days`) and what its model call in progress may still cost (`pendingUsd`).
 * Both are in `help-self-heal-spend.json`: an older build reads `help-self-heal.json` strictly, so it gets no new field.
 */
export type HealEntry = z.infer<typeof EntrySchema> & { days?: DayCost[]; pendingUsd?: number };

const SpendFileSchema = z
  .object({
    version: z.literal(1),
    entries: z.record(z.string().max(400), z.object({ days: z.array(DayCostSchema).max(32), pendingUsd: z.number().min(0).optional() }).strict()),
  })
  .strict();
type SpendFile = z.infer<typeof SpendFileSchema>;

const FileSchema = z
  .object({
    version: z.literal(1),
    /** Failures that ended before this are not looked into: the time self-healing was switched on. */
    since: z.iso.datetime().optional(),
    entries: z.array(EntrySchema),
    done: z.array(z.string().max(400)),
  })
  .strict();
export type HealFile = Omit<z.infer<typeof FileSchema>, "entries"> & { entries: HealEntry[] };

export const healPath = (): string => join(dataHome(), "help-self-heal.json");
export const healSpendPath = (): string => join(dataHome(), "help-self-heal-spend.json");
/** The key of a failure: `<run>|<step>`, and `<run>|<step>|rule` for one a fixed rule explains (a separate try). */
export const healKey = (runId: string, step: string, kind?: "rule"): string => (kind === "rule" ? `${runId}|${step}|rule` : `${runId}|${step}`);

const dayOf = (iso: string): string => iso.slice(0, 10);
/** The spending by day; an entry without it spent its cost on the day of `spentAt`, else of `at`. */
const daysOf = (e: HealEntry): DayCost[] => e.days ?? (e.costUsd > 0 ? [{ day: dayOf(e.spentAt ?? e.at), usd: e.costUsd }] : []);
const spentOn = (e: HealEntry, day: string): number => daysOf(e).reduce((n, d) => (d.day === day ? n + d.usd : n), 0);
const spentAll = (e: HealEntry): number => daysOf(e).reduce((n, d) => n + d.usd, 0);

/** `days` with `usd` added on `day`, oldest first. */
function addDay(days: readonly DayCost[], day: string, usd: number): DayCost[] {
  const sum = new Map(days.map((d) => [d.day, d.usd]));
  sum.set(day, (sum.get(day) ?? 0) + usd);
  return [...sum].map(([k, v]) => ({ day: k, usd: v })).sort((a, b) => (a.day < b.day ? -1 : 1));
}

/**
 * An entry as this build holds it: `spentAt` is in `days`, and the days of a finished one add up to its cost. A higher
 * cost (an older build finished it) goes on the day of `spentAt`, else of `at`.
 */
function reconciled(e: HealEntry): HealEntry {
  const { spentAt, ...rest } = e;
  let days = daysOf(e);
  const extra = e.result === "running" ? 0 : e.costUsd - spentAll(e);
  if (extra > 1e-9) days = addDay(days, dayOf(spentAt ?? e.at), extra);
  return days.length || rest.pendingUsd !== undefined ? { ...rest, days } : rest;
}

const readMain = (): z.infer<typeof FileSchema> => readJsonFile(healPath(), FileSchema, { version: 1, entries: [], done: [] });
const readSpend = (): SpendFile => readJsonFile<SpendFile>(healSpendPath(), SpendFileSchema, { version: 1, entries: {} });
const merged = (main: z.infer<typeof FileSchema>, spend: SpendFile): HealFile => ({
  ...main,
  entries: main.entries.map((e) => reconciled({ ...e, ...(Object.hasOwn(spend.entries, e.key) ? spend.entries[e.key] : {}) })),
});

/** The stored record. A missing file is empty; one that cannot be read or has the wrong form is a `StoreError`. */
export const readStore = (): HealFile => merged(readMain(), readSpend());

/** What the record shows to a reader: the time self-healing was switched on, the entries and the keys of dropped ones. */
export interface HealView {
  since?: string;
  entries: HealEntry[];
  done: readonly string[];
}

/** The record for showing only: empty when the file cannot be read; the entries without the days when only those cannot. Never throws. */
export function readHealView(): HealView {
  try {
    const main = readMain();
    const base = { ...(main.since !== undefined ? { since: main.since } : {}), done: main.done };
    try {
      return { ...base, entries: merged(main, readSpend()).entries };
    } catch {
      return { ...base, entries: main.entries };
    }
  } catch {
    return { entries: [], done: [] };
  }
}

/** The entries for showing only: none when the file cannot be read; without the days when only those cannot. */
export const readHeal = (): HealEntry[] => readHealView().entries;

/** Reads, changes and writes under one lock. `fn` returns the new file (or nothing) and the answer. Throws when it cannot. */
function mutate<T>(fn: (file: HealFile) => [HealFile | undefined, T]): T {
  return withAuthLock(() => mutateLocked(fn));
}

/**
 * `mutate` for a caller that already holds the lock. The file of the days is written first: a stop or a failure between
 * the two writes leaves the spending stored, and the same change made again adds nothing twice.
 */
function mutateLocked<T>(fn: (file: HealFile) => [HealFile | undefined, T]): T {
  const main = readMain();
  const spend = readSpend();
  const [next, out] = fn(merged(main, spend));
  if (!next) return out;
  const records: SpendFile["entries"] = {};
  const entries = next.entries.map((e) => {
    const { days, pendingUsd, ...rest } = reconciled(e);
    if (days) records[rest.key] = { days, ...(pendingUsd !== undefined ? { pendingUsd } : {}) };
    return rest;
  });
  if (JSON.stringify(records) !== JSON.stringify(spend.entries)) writeJsonFile(healSpendPath(), { version: 1, entries: records });
  const file = { ...next, entries };
  if (JSON.stringify(file) !== JSON.stringify(main)) writeJsonFile(healPath(), file);
  return out;
}

/** The id of the one try of a failure in its audit line: the same for the same entry, also after a restart. */
export const healAttemptId = (e: Pick<HealEntry, "key" | "at">): string => createHash("sha256").update(`${e.key}|${e.at}`).digest("hex").slice(0, 16);

/**
 * What self-healing has spent on the day of `now`, for people's questions: what was spent on that day and, of a running
 * investigation, what its model call in progress may cost. A reservation not yet used does not count: questions go first.
 */
export function healCostToday(entries: readonly HealEntry[], now: Date): number {
  const day = dayOf(now.toISOString());
  return entries.reduce((n, e) => n + spentOn(e, day) + (e.result === "running" ? (e.pendingUsd ?? 0) : 0), 0);
}

/**
 * What self-healing holds of the day of `now`: what was spent on it and, of a running investigation, the rest of its
 * reservation (or what its call in progress may cost, when higher).
 */
export function healSpentToday(entries: readonly HealEntry[], now: Date, exceptKey?: string): number {
  const day = dayOf(now.toISOString());
  return entries
    .filter((e) => e.key !== exceptKey)
    .reduce((n, e) => n + spentOn(e, day) + (e.result === "running" ? Math.max(e.pendingUsd ?? 0, (e.reservedUsd ?? 0) - spentAll(e)) : 0), 0);
}

export interface HealCandidate {
  run: string;
  step: string;
  fingerprint: string;
  /** Set for a failure a fixed rule explains; it only changes the key, nothing is stored of it. */
  kind?: "rule";
}
export interface HealLimits {
  perRunUsd: number;
  perDayUsd: number;
  /** What `help.daily_budget_usd` has left after people's questions of today; undefined when it does not apply. */
  helpLeftUsd?: number;
}
export type Claim = "go" | "done" | "looked-into-before" | "daily-limit" | "full";

type Readable = { readonly entries: readonly HealEntry[]; readonly done: readonly string[] };

export const isKnown = (file: Readable, key: string): boolean => file.done.includes(key) || file.entries.some((e) => e.key === key);

/** What a claim of a failure would find and leave: the verdict, and the record with the old audited entries reduced to keys. */
interface ClaimPlan {
  claim: Claim;
  key: string;
  fingerprint: string;
  entries: HealEntry[];
  done: string[];
}

/**
 * The decision of `claimHeal`, without writing: the same code says what a claim would do and what the record shows. The
 * old audited entries are compacted before the capacity is checked, as the claim does.
 */
function planClaim(file: Readable, c: HealCandidate, limits: HealLimits, now: Date): ClaimPlan {
  const key = healKey(c.run, c.step, c.kind);
  const fingerprint = createHash("sha256").update(c.fingerprint).digest("hex");
  if (isKnown(file, key)) return { claim: "done", key, fingerprint, entries: [], done: [] };
  const from = new Date(now.getTime() - HEAL_KEEP_DAYS * 86_400_000).toISOString();
  const old = (e: HealEntry) => e.at < from && e.audited === true;
  const done = [...file.done, ...file.entries.filter(old).map((e) => e.key)];
  const entries = file.entries.filter((e) => !old(e));
  // checked before anything is appended
  if (entries.length >= ENTRIES_MAX || done.length + entries.length >= KEYS_MAX) return { claim: "full", key, fingerprint, entries, done };
  const spent = healSpentToday(entries, now);
  const before = entries.some((e) => e.fingerprint === fingerprint && e.at >= from && INVESTIGATED.includes(e.result));
  const fits = spent + limits.perRunUsd <= limits.perDayUsd && (limits.helpLeftUsd === undefined || spent + limits.perRunUsd <= limits.helpLeftUsd);
  let claim: Claim = "daily-limit";
  if (before) claim = "looked-into-before";
  else if (fits) claim = "go";
  return { claim, key, fingerprint, entries, done };
}

/**
 * The one try of a failure. "go" has reserved the cost and written a running entry; "looked-into-before" and
 * "daily-limit" have recorded that; "done" and "full" have written nothing. Throws when the file cannot be read or written.
 */
export function claimHeal(c: HealCandidate, limits: HealLimits, now: Date): Claim {
  return mutate<Claim>((file) => {
    const plan = planClaim(file, c, limits, now);
    if (plan.claim === "done" || plan.claim === "full") return [undefined, plan.claim];
    const entry: HealEntry = {
      key: plan.key,
      run: c.run,
      step: c.step,
      fingerprint: plan.fingerprint,
      at: now.toISOString(),
      result: plan.claim === "go" ? "running" : plan.claim,
      costUsd: 0,
      ...(plan.claim === "go" ? { reservedUsd: limits.perRunUsd } : {}),
    };
    return [{ ...file, entries: [...plan.entries, entry], done: plan.done }, plan.claim];
  });
}

export interface HealOutcome {
  result: HealResult;
  costUsd: number;
  days?: DayCost[];
  cause?: string;
  confirmed?: boolean;
  question?: HealQuestion;
}

/** The result of a claimed failure: the real cost replaces the reservation. */
export function finishHeal(key: string, outcome: HealOutcome): void {
  mutate((file) => {
    const entries = file.entries.map((e) => {
      if (e.key !== key || e.result !== "running") return e;
      const { reservedUsd: _reserved, pendingUsd: _pending, ...rest } = e;
      return { ...rest, ...outcome };
    });
    return [{ ...file, entries }, undefined];
  });
}

/**
 * Stores what a running investigation has spent on each day, and what its call in progress may still cost, so questions
 * see it. Throws when it cannot be written.
 */
export function noteHealSpend(key: string, days: readonly DayCost[], pendingUsd?: number): void {
  const kept = days.filter((d) => Number.isFinite(d.usd) && d.usd >= 0);
  mutate((file) => {
    if (!file.entries.some((e) => e.key === key && e.result === "running")) return [undefined, undefined];
    const entries = file.entries.map((e) => {
      if (e.key !== key || e.result !== "running") return e;
      const { pendingUsd: _old, ...rest } = e;
      return { ...rest, days: kept, ...(pendingUsd !== undefined && Number.isFinite(pendingUsd) && pendingUsd > 0 ? { pendingUsd } : {}) };
    });
    return [{ ...file, entries }, undefined];
  });
}

/**
 * Entries a stopped server left as running: failed, and the reservation (or a higher stored cost) is taken as their cost.
 * What is not stored as spent may have been spent after midnight: it counts on the latest day it can be of, which is
 * `maxMs` (the time an investigation may take) after the claim, never later than `now`, and never before the last day
 * that is stored.
 */
export function settleRunning(now: Date = new Date(), maxMs = 0): void {
  mutate((file) => {
    if (!file.entries.some((e) => e.result === "running")) return [undefined, undefined];
    const entries = file.entries.map((e) => {
      if (e.result !== "running") return e;
      const { reservedUsd, pendingUsd, ...rest } = e;
      const spent = spentAll(e);
      const costUsd = Math.max(reservedUsd ?? 0, e.costUsd, spent + (pendingUsd ?? 0));
      const latest = dayOf(new Date(Math.min(now.getTime(), Date.parse(e.at) + maxMs)).toISOString());
      const day = daysOf(e).reduce((last, d) => (d.day > last ? d.day : last), latest);
      const days = costUsd > spent ? addDay(daysOf(e), day, costUsd - spent) : daysOf(e);
      return { ...rest, result: "failed" as const, costUsd, days };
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

export interface HealPendingFacts {
  /** Self-healing is on and has a model to investigate with. */
  on: boolean;
  /** The time it was switched on: failures that ended before are not looked into. */
  since?: string;
  /** The keys of entries dropped from the record. */
  done: readonly string[];
  limits: HealLimits;
  now: Date;
  /** The failure self-healing would look into (`healCandidate`); called only when every cheaper check says it may. */
  lookInto: () => HealCandidateStep | undefined;
}
export type HealCandidateStep = Pick<HealCandidate, "step" | "fingerprint" | "kind">;

/** The results of an action of self-healing that mean the Foundry changed something, or is changing it now. */
const ACTED = ["started", "done", "queued"];

/**
 * Whether self-healing still looks into a failed run, or has repaired it: the run is the Foundry's turn, not the person's.
 * True when an action for the run since it ended is started, done or queued; when an investigation of it is running; or,
 * with no entry yet, when the next look would claim it (the claim's own decision, so capacity, the same-error rule and both
 * daily limits agree). Any finished result stored since the run ended gives it back to the person. Pure.
 */
export function healPending(
  entries: readonly HealEntry[],
  acts: readonly { run: string; at: string; result: string }[],
  run: Pick<RunSummary, "runId" | "status" | "finishedAt">,
  f: HealPendingFacts,
): boolean {
  if (!f.on || run.status !== "failed" || !run.finishedAt) return false;
  const end = run.finishedAt;
  if (acts.some((a) => a.run === run.runId && a.at >= end && ACTED.includes(a.result))) return true;
  const mine = entries.filter((e) => e.run === run.runId && e.at >= end);
  if (mine.some((e) => e.result === "running")) return true;
  if (mine.length > 0) return false;
  if (f.since === undefined || end < f.since) return false;
  const found = f.lookInto();
  if (!found) return false;
  return planClaim({ entries, done: f.done }, { run: run.runId, ...found }, f.limits, f.now).claim === "go";
}

/** The question of a failed run: the newest one asked since the run ended. */
export function askedFor(entries: readonly HealEntry[], run: Pick<RunSummary, "runId" | "status" | "finishedAt">): HealQuestion | undefined {
  if (run.status !== "failed") return undefined;
  // the entries are in the order they were claimed: the last match is the newest
  return entries.filter((e) => e.run === run.runId && e.result === "asked" && e.at >= (run.finishedAt ?? "")).at(-1)?.question;
}
