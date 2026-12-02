import { isRefinementRun } from "../auth/run-owner.js";

/** A schedule chore of a watcher (the daily release, the daily report): `watcher <id> schedule`. */
export const isChoreRun = (source?: string): boolean => typeof source === "string" && /^watcher \S+ schedule$/.test(source);

/** Runs that use no story slot: architect runs of a refinement session and schedule chores. Pure, so the monitor can share the scheduler's rule. */
export const ownLane = (source?: string): boolean => isRefinementRun(source) || isChoreRun(source);
