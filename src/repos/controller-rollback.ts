import { auditActions } from "../auth/audit.js";
import { changeDetail, watcherChanges } from "../auth/audit-changes.js";
import { liveRedactor, type Redactor } from "../credentials/redact.js";
import type { ControllerSettings } from "../config.js";
import { controllerOffWhy, reserveControllerRollback } from "./controller-limits.js";
import { REASON_MAX, SettingBackupError, UNDO_WORDS, cleanReason, listSettingBackups } from "./setting-backups.js";
import { CONTROLLER_BY } from "./watcher-controller.js";
import { watcherAuditPrefix } from "./watcher-preview.js";
import { storedEntryOf, undoProblems, undoWatcherChange } from "./watchers.js";

/**
 * Checks a change the controller made (#1315, epic #1297). The runs of the watcher are measured before and after the change.
 * When failures or the waiting time got worse, the change is undone as the Foundry, with a reason, and reported.
 * The measure is passed in; nothing calls this yet.
 */

export const ROLLBACK_MIN_RUNS = 5;
export const ROLLBACK_WINDOW_MAX_MS = 7 * 86_400_000;
export const FAILURE_RISE = 0.1;
export const WAIT_FACTOR = 1.25;
export const WAIT_RISE_MS = 60_000;
export const MEASURE_TIMEOUT_MS = 10_000;

export interface OutcomeMeasure {
  counted: number;
  failures: number;
  /** The average wait per run, in ms. */
  waitMs: number;
}

export interface MeasureQuery {
  repoId: string;
  watcherId: string;
  /** Inclusive. */
  from: Date;
  /** Exclusive. */
  to: Date;
}

export interface RollbackDeps {
  measure: (q: MeasureQuery, signal: AbortSignal) => Promise<OutcomeMeasure | undefined>;
  now?: () => Date;
  audit?: (by: string, repoId: string, lines: string[]) => void;
  onSaved?: () => void;
  redactor?: Redactor;
  measureTimeoutMs?: number;
  /** The switch, read on every call (#1317). Required: it cannot be skipped by accident. */
  settings: () => ControllerSettings;
}

export interface Verdict {
  worse: boolean;
  why: string;
}

export type RollbackOutcome =
  | { status: "waiting"; backupId: string; why: string }
  | { status: "kept"; backupId: string; why: string; before?: OutcomeMeasure; after?: OutcomeMeasure }
  | { status: "rolled-back"; backupId: string; undoId: string; why: string; before: OutcomeMeasure; after: OutcomeMeasure; lines: string[]; warning?: string }
  | { status: "refused"; backupId: string; why: string }
  | { status: "failed"; backupId: string; why: string };

const pct = (n: number): string => `${Math.round(n * 100)}%`;
const secs = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 6000) / 10} min` : `${Math.round(ms / 100) / 10} s`);

/** Decides whether the numbers after a change are worse than before. Pure. */
export function judgeChange(before: OutcomeMeasure, after: OutcomeMeasure): Verdict {
  const parts: string[] = [];
  const shareBefore = before.counted > 0 ? before.failures / before.counted : 0;
  const shareAfter = after.counted > 0 ? after.failures / after.counted : 0;
  // a small epsilon keeps a rise of exactly 0.10 from being lost to rounding
  if (shareAfter - shareBefore >= FAILURE_RISE - 1e-9) {
    parts.push(`failures rose from ${pct(shareBefore)} to ${pct(shareAfter)} (${before.counted} runs before, ${after.counted} after)`);
  }
  if (after.waitMs >= before.waitMs * WAIT_FACTOR && after.waitMs - before.waitMs >= WAIT_RISE_MS) {
    parts.push(`the average wait rose from ${secs(before.waitMs)} to ${secs(after.waitMs)}`);
  }
  if (parts.length) return { worse: true, why: parts.join("; ") };
  return { worse: false, why: "failures and waiting time are not worse after the change" };
}

const validMeasure = (m: unknown): m is OutcomeMeasure => {
  if (typeof m !== "object" || m === null) return false;
  const { counted, failures, waitMs } = m as Record<string, unknown>;
  return (
    typeof counted === "number" && typeof failures === "number" && typeof waitMs === "number" &&
    Number.isInteger(counted) && Number.isInteger(failures) && Number.isFinite(waitMs) &&
    counted >= 0 && failures >= 0 && waitMs >= 0 && failures <= counted
  );
};

/** The default writer: `auditActions` only reports a failure to its log, so a logged problem is thrown for the caller's warning. */
const defaultAudit = (by: string, repoId: string, lines: string[]): void => {
  const logged: string[] = [];
  auditActions((msg) => { logged.push(msg); }, by, "repo-change", repoId, lines);
  if (logged.length) throw new Error("the audit lines could not be written");
};

type Measured = { ok: true; before: OutcomeMeasure; after: OutcomeMeasure } | { ok: false; why: string };

/** Measures both windows at once. One signal and one timer; the timer is cleared on every path and a late rejection is caught. */
async function measureBoth(deps: RollbackDeps, repoId: string, watcherId: string, b: { from: Date; at: Date; to: Date }): Promise<Measured> {
  const controller = new AbortController();
  const ms = deps.measureTimeoutMs ?? MEASURE_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, ms);
  });
  try {
    const run = (from: Date, to: Date): Promise<OutcomeMeasure | undefined> => {
      const p = Promise.resolve().then(() => deps.measure({ repoId, watcherId, from, to }, controller.signal));
      p.catch(() => undefined);
      return p;
    };
    const both = Promise.all([run(b.from, b.at), run(b.at, b.to)]);
    both.catch(() => undefined);
    const got = await Promise.race([both, timeout]);
    if (got === "timeout") return { ok: false, why: "the measure did not answer in time" };
    const [before, after] = got;
    if (!validMeasure(before) || !validMeasure(after)) return { ok: false, why: "the measure gave no valid numbers" };
    return { ok: true, before, after };
  } catch {
    controller.abort();
    return { ok: false, why: "the measure failed" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function reviewControllerChange(backupId: string, deps: RollbackDeps): Promise<RollbackOutcome> {
  const redactor = deps.redactor ?? liveRedactor();
  const scrub = (t: string): string => cleanReason(t, redactor) ?? "";
  const id = typeof backupId === "string" ? backupId.slice(0, 100) : "";
  const refused = (why: string): RollbackOutcome => ({ status: "refused", backupId: id, why });
  if (typeof backupId !== "string" || !backupId || backupId.length > 100) return refused("the backup id is not valid");

  try {
    const b = listSettingBackups({}, storedEntryOf()).find((x) => x.id === backupId);
    if (!b) return refused(UNDO_WORDS["not-found"]);
    if (b.actor !== "controller" || b.action !== "change") return refused("only a change the controller made is rolled back");
    // off: nothing is measured and nothing is rolled back (#1317)
    const off = controllerOffWhy(deps.settings(), b.repoId);
    if (off) return refused(off);
    const problem = undoProblems()(b);
    if (problem) return refused(problem);

    const now = (deps.now ?? (() => new Date()))().getTime();
    const at = Date.parse(b.at);
    if (!Number.isFinite(at) || !Number.isFinite(now) || at > now) return refused("the time of the change is not valid");
    const since = now - at;
    const span = Math.min(since, ROLLBACK_WINDOW_MAX_MS);

    const m = await measureBoth(deps, b.repoId, b.watcherId, { from: new Date(at - span), at: new Date(at), to: new Date(at + span) });
    if (!m.ok) return { status: "failed", backupId, why: m.why };
    const { before, after } = m;

    if (before.counted < ROLLBACK_MIN_RUNS || after.counted < ROLLBACK_MIN_RUNS) {
      if (since < ROLLBACK_WINDOW_MAX_MS) return { status: "waiting", backupId, why: "too few runs to judge yet" };
      return { status: "kept", backupId, why: "too few runs to judge after 7 days", before, after };
    }
    const verdict = judgeChange(before, after);
    if (!verdict.worse) return { status: "kept", backupId, why: verdict.why, before, after };

    const changedPaths = watcherChanges(b.before ?? {}, b.after ?? {}).map((c) => c.path);
    const paths = changedPaths.join(", ");
    const reason = (cleanReason(`rolled back ${paths}: ${verdict.why}`, redactor) ?? "rolled back").slice(0, REASON_MAX);
    // the measure took time: the switch is looked at again, and the cooldown of the settings is written BEFORE the undo,
    // so a failed write stops the rollback and a restart in between cannot restore a setting without its cooldown
    const offNow = controllerOffWhy(deps.settings(), b.repoId);
    if (offNow) return refused(offNow);
    const noted = reserveControllerRollback({ repoId: b.repoId, watcherId: b.watcherId, paths: changedPaths }, new Date(now));
    if (!noted.ok) return refused(noted.why);
    let undone;
    try {
      undone = undoWatcherChange(backupId, { by: CONTROLLER_BY, actor: "controller", reason, redactor });
    } catch (e) {
      // a refused undo wrote nothing, so its cooldown entries go again; any other error may have written: they stay (safe side)
      if (e instanceof SettingBackupError) {
        const left = noted.release();
        return refused(scrub(left ? `${e.message}; ${left}` : e.message));
      }
      return { status: "failed", backupId, why: scrub(e instanceof Error ? e.message : "the rollback failed") || "the rollback failed" };
    }

    const lines = [
      scrub(`watcher ${b.watcherId} (controller): rolled back: ${verdict.why}`),
      ...watcherChanges(undone.before ?? {}, undone.after ?? {}).map((c) => scrub(changeDetail(c, watcherAuditPrefix(b.watcherId, "controller")))),
    ];
    const warnings: string[] = [];
    try {
      (deps.audit ?? defaultAudit)(CONTROLLER_BY, b.repoId, lines);
    } catch {
      warnings.push("the change is rolled back, but its audit lines could not be written");
    }
    try {
      deps.onSaved?.();
    } catch {
      warnings.push("the change is rolled back, but the follow-up after the save failed");
    }
    return { status: "rolled-back", backupId, undoId: undone.undo.id, why: scrub(verdict.why), before, after, lines, ...(warnings.length ? { warning: warnings.join("; ") } : {}) };
  } catch (e) {
    return { status: "failed", backupId, why: scrub(e instanceof Error ? e.message : "the review failed") || "the review failed" };
  }
}
