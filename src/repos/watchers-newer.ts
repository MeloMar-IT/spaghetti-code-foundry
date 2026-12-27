import { existsSync } from "node:fs";
import { join } from "node:path";
import { dataHome } from "../auth/store.js";

/**
 * What the version before pr-review watchers (#1732) does not know about a repository watcher. The older reader rejects the
 * whole of repo-watchers.json when one entry has one of these, so `scf watchers downgrade` (watchers-downgrade.ts) moves them to
 * the side file. This module imports nothing from watchers.ts: both watchers.ts and watchers-downgrade.ts import it.
 */

/** The side file of `scf watchers downgrade`: present while repo-watchers.json is prepared for an older version. */
export const watchersDowngradePath = (): string => join(dataHome(), "repo-watchers-downgrade.json");

/** The `source` values the older version rejects. */
export const NEWER_WATCHER_SOURCES: readonly string[] = ["pr-review"];

/** The watcher options the older version rejects. A new repository-watcher option goes here too (a test checks it). */
export const NEWER_WATCHER_OPTIONS = ["max_reviews_per_day", "connectors"] as const;

/** The newer options a watcher (or a part of one) names. */
export function newerWatcherKeys(w: Record<string, unknown>): string[] {
  const keys: string[] = NEWER_WATCHER_OPTIONS.filter((k) => w[k] !== undefined);
  if (typeof w.source === "string" && NEWER_WATCHER_SOURCES.includes(w.source)) keys.unshift("source");
  return keys;
}

/** True when the watcher has a source or an option the older version rejects. */
export const holdsNewerWatcherFields = (w: Record<string, unknown>): boolean => newerWatcherKeys(w).length > 0;

export const WATCHERS_PREPARED_PROBLEM =
  "repo-watchers.json is prepared for an older version, so a watcher cannot have source pr-review, max_reviews_per_day or connectors now; run: scf watchers downgrade-undo first";

/** A sentence when the side file exists and `w` holds newer fields (the older version would reject the file); otherwise undefined. */
export function downgradeWatcherProblem(w: Record<string, unknown>): string | undefined {
  return holdsNewerWatcherFields(w) && existsSync(watchersDowngradePath()) ? WATCHERS_PREPARED_PROBLEM : undefined;
}
