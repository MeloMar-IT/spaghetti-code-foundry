import { columnOf, type Phase } from "../board.js";
import type { NextStep } from "../next-step.js";

/**
 * Where the story of a filed repository stands (#1762), in the board's words. Pure: the server passes in the watcher's record and the
 * run's pull request. Nothing here calls GitHub.
 */

export type RepoState = "queued" | "building" | "waiting" | "pull_request" | "done" | "failed";
export interface RepoProgress { state: RepoState; status?: string; pullRequest?: string }

/** The link of a pull request of this very repository (any case); undefined for any other text. */
export function pullRequestOf(url: unknown, repo: string): string | undefined {
  if (typeof url !== "string" || url.length > 300) return undefined;
  const m = /^https:\/\/github\.com\/([\w.-]{1,100})\/([\w.-]{1,100})\/pull\/[1-9]\d{0,9}$/.exec(url);
  if (!m) return undefined;
  return `${m[1]}/${m[2]}`.toLowerCase() === repo.toLowerCase() ? url : undefined;
}

/** The state of a story from its record. No record yet: queued. A known pull request turns queued or building into `pull_request`. */
export function progressOf(next: NextStep | undefined, o: { phase?: Phase; pullRequest?: string } = {}): RepoProgress {
  const link = o.pullRequest !== undefined ? { pullRequest: o.pullRequest } : {};
  if (!next) return { state: "queued" };
  const column = columnOf(next, o.phase);
  let state: RepoState;
  switch (column) {
    case "done": state = "done"; break;
    case "failed": state = "failed"; break;
    case "waiting": case "your_turn": state = "waiting"; break;
    case "queued": state = "queued"; break;
    case "planning": case "coding": case "reviewing": case "merging": state = "building"; break;
    case undefined:
      if (next.kind === "issue_closed") state = "done";
      else if (next.kind === "interrupted" || next.kind === "cancelled") state = "failed";
      else state = "waiting";
      break;
    default: { const never: never = column; throw new Error(`unknown column ${String(never)}`); }
  }
  if (o.pullRequest !== undefined && (state === "queued" || state === "building")) state = "pull_request";
  return { state, status: next.status, ...link };
}
