import type { User } from "../auth/users.js";
import type { Config, WatcherConfig } from "../config.js";
import { watcherAccount } from "../queue/watcher.js";
import { HttpError } from "./http.js";
import type { ApiContext } from "./server.js";

/**
 * The four-eyes rule (#1703): with `approvals.four_eyes` on, nobody approves a change they started, and a service account
 * approves nothing. One place holds the rule, so the server's 403 and the text the pages show are the same sentence.
 */

export const OWN_CHANGE = "You started this change, and here a second person must approve it.";
export const SERVICE_APPROVAL = "A service account cannot approve here: a second person must approve every change.";

type Who = Pick<User, "id" | "kind">;
type Setting = Pick<Config, "approvals">;

export const fourEyesOn = (config: Setting): boolean => config.approvals.four_eyes === true;

/** Why this account may not approve a change that `starter` started; undefined when it may (setting off, someone else, starter unknown). */
export function approvalRefusal(config: Setting, user: Who, starter: string | undefined): string | undefined {
  if (!fourEyesOn(config)) return undefined;
  if (user.kind === "service") return SERVICE_APPROVAL;
  if (starter !== undefined && starter === user.id) return OWN_CHANGE;
  return undefined;
}

/** Throws a 403 with the reason when `approvalRefusal` gives one. */
export function refuseOwnApproval(config: Setting, user: Who, starter: string | undefined): void {
  const why = approvalRefusal(config, user, starter);
  if (why !== undefined) throw new HttpError(403, why);
}

/** `{ approveRefused }` for a run that waits and that this account may not approve; else `{}`. */
export function approvalNote(config: Setting, user: Who, run: { status?: string; owner?: string }): { approveRefused?: string } {
  if (run.status !== "waiting") return {};
  const why = approvalRefusal(config, user, run.owner);
  return why === undefined ? {} : { approveRefused: why };
}

/** The account that started a story of a watcher: the owner of its run, else the watcher's own account. */
export function storyStarter(ctx: ApiContext, cfg: WatcherConfig | undefined, runId?: string): string | undefined {
  const owner = runId ? ctx.scheduler.ownerOf(runId) : undefined;
  if (owner !== undefined) return owner;
  return cfg ? watcherAccount(cfg) : undefined;
}

/** The account that started a Your turn item: the owner of its run (the item's, else the tracked issue's), else the watcher's account. */
export function itemStarter(ctx: ApiContext, item: { next: { runId?: string; issue?: number }; watcher?: string }): string | undefined {
  const tracked = ctx.watchers.tracked().find((t) => t.watcher.id === item.watcher);
  const runId = item.next.runId ?? (item.next.issue === undefined ? undefined : tracked?.issues.find((i) => i.issue === item.next.issue)?.runId);
  return storyStarter(ctx, tracked?.watcher, runId);
}
