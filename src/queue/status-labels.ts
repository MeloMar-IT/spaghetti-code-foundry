/** The status labels on issues, and which one fits what its job and newest run are doing. */
import type { WatcherConfig } from "../config.js";
import { isRestartStop } from "../errors.js";
import { isOverruledStop, isStoppedCancel, type RunSummary } from "../engine/state.js";
import { LABEL_WORDS, STATUS_LABEL_NAMES } from "../words.js";
import { isRefusedCommandStop } from "./blocked-stop.js";
import { isPaused } from "./waiting-issues.js";

/** Status labels the watcher puts on issues. Remove one to have the issue picked up again. */
export const STATUS_LABELS = {
  working: { name: STATUS_LABEL_NAMES.working, color: "1d4ed8", description: LABEL_WORDS.working },
  done: { name: STATUS_LABEL_NAMES.done, color: "15803d", description: LABEL_WORDS.done },
  needsInfo: { name: STATUS_LABEL_NAMES.needsInfo, color: "d97706", description: LABEL_WORDS.needsInfo },
  waiting: { name: STATUS_LABEL_NAMES.waiting, color: "7c3aed", description: LABEL_WORDS.waiting },
  failed: { name: STATUS_LABEL_NAMES.failed, color: "b91c1c", description: LABEL_WORDS.failed },
  queued: { name: STATUS_LABEL_NAMES.queued, color: "64748b", description: LABEL_WORDS.queued },
} as const;
export type LabelKey = keyof typeof STATUS_LABELS;
export type LabelNames = Record<LabelKey, string>;
/** What the issue's job does now: it runs, it waits for its turn, or there is none. */
export type JobState = "active" | "queued" | undefined;

const norm = (s: string) => s.trim().toLowerCase(); // GitHub label names ignore case

/** The default name of the queued label, or the first free one when another status label already uses it. */
function freeQueuedName(others: string[]): string {
  const used = new Set(others.map(norm));
  const free = [STATUS_LABEL_NAMES.queued, "factory:queued"].find((n) => !used.has(norm(n)));
  if (free) return free;
  let i = 2;
  while (used.has(`factory:queued-${i}`)) i++;
  return `factory:queued-${i}`;
}

/** Status label names for a watcher: its own names where set, factory:* otherwise. */
export function labelNames(cfg: Pick<WatcherConfig, "status_labels">): LabelNames {
  const o = cfg.status_labels ?? {};
  const names = {
    working: o.working ?? STATUS_LABELS.working.name,
    done: o.done ?? STATUS_LABELS.done.name,
    needsInfo: o.needs_info ?? STATUS_LABELS.needsInfo.name,
    waiting: o.waiting ?? STATUS_LABELS.waiting.name,
    failed: o.failed ?? STATUS_LABELS.failed.name,
  };
  return { ...names, queued: o.queued ?? freeQueuedName(Object.values(names)) };
}

/** A cancel nothing resumes by itself: by a person, an account block, while stopped, or by an older version. Only a stop for a restart goes on (#1261). */
export const cancelledForGood = (s: Pick<RunSummary, "status" | "reason">): boolean => s.status === "cancelled" && !isRestartStop(s.reason);

/** The status label a run's issue should carry when no job of it is queued or active; none for a run cancelled while it was stopped. */
export function labelFor(s: RunSummary, L: LabelNames): string | undefined {
  if (s.status === "cancelled" && isStoppedCancel(s.reason)) return undefined;
  switch (s.status) {
    case "succeeded": return L.done;
    case "waiting": return L.waiting;
    case "stopped": return isRefusedCommandStop(s) ? L.failed : isPaused(s) || isOverruledStop(s) ? L.queued : L.needsInfo;
    case "running": return L.working;
    default: return /interrupted/.test(s.reason ?? "") && !cancelledForGood(s) ? L.queued : L.failed;
  }
}

/** While another story holds the watcher's one-at-a-time lock: done or failed when the worn status label lies about a finished run; else undefined. */
export function lockedLabelFix(status: string | undefined, run: RunSummary | undefined, L: LabelNames): string | undefined {
  if (!run || !status || status === L.done || (run.status === "cancelled" && !cancelledForGood(run))) return undefined;
  if (!labelLies(status, undefined, run, L)) return undefined;
  const want = labelFor(run, L);
  return want === L.done || want === L.failed ? want : undefined;
}

export const jobLabel = (job: "active" | "queued", L: LabelNames): string => (job === "active" ? L.working : L.queued);

/** Working or queued: the Foundry has the issue, nothing is needed from a person. */
export const isBusyLabel = (status: string | undefined, L: LabelNames): boolean => !!status && (status === L.working || status === L.queued);

/**
 * Does the issue's status label disagree with its job or newest run? Returns the label (its key) and what is true, or
 * undefined when they fit. A done label is left alone, as the watcher does; an issue without a run or a label fits.
 * A run stopped for a restart fits the queued label too (the watcher resumes it).
 */
export function labelLies(status: string | undefined, job: JobState | false, run: RunSummary | undefined, L: LabelNames): { label: string; run: string } | undefined {
  if (!status || status === L.done) return undefined;
  const key = (Object.keys(L) as LabelKey[]).find((k) => L[k] === status);
  if (!key) return undefined;
  if (job) return status === jobLabel(job, L) ? undefined : { label: key, run: job === "active" ? "working" : "queued" };
  if (!run) return undefined;
  if (status === labelFor(run, L) || (run.status === "cancelled" && status === L.queued && !cancelledForGood(run))) return undefined;
  return { label: key, run: run.status };
}
