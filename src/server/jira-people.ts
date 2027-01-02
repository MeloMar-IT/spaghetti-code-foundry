import { findOwnedProject } from "../auth/repos.js";
import { permissionsAt, roleMap } from "../auth/roles.js";
import { getUser, userByJiraAccount, userByLinearUser, type User } from "../auth/users.js";
import { loadConfig } from "../config.js";
import type { JiraApproveTarget, JiraPerson } from "../queue/jira-replies.js";
import { DEFAULT_WORKSPACE, suppliedWorkspaces } from "../workspaces/list.js";
import { allowedAt, answered, placesOfRun } from "./access-scope.js";
import { approvalRefusal } from "./four-eyes.js";
import { refreshStream } from "./platform-access.js";
import { targetOfRepo } from "./role-check.js";

/**
 * The Foundry account a Jira account is mapped to (#1947), for the replies (#1948) and the approvals (#1949) of the Jira watcher.
 * Only an active person account counts: a blocked account is as good as not mapped.
 * An unreadable accounts file throws, so the caller waits and nothing is taken as "not mapped".
 */
export function jiraPersonOf(accountId: string): JiraPerson | undefined {
  const user = userByJiraAccount(accountId);
  if (!user || user.status !== "active") return undefined;
  return { userId: user.id, name: user.name, mayApprove: (t) => jiraMayApprove(user.id, t) };
}

/**
 * The Foundry account a Linear user id is mapped to (#2100), for the replies and approvals of the Linear watcher (#1747). The same rules
 * as for Jira: only an active person account counts, an unreadable accounts file throws, and the right to approve is the same check.
 */
export function linearPersonOf(userId: string): JiraPerson | undefined {
  const user = userByLinearUser(userId);
  if (!user || user.status !== "active") return undefined;
  return { userId: user.id, name: user.name, mayApprove: (t) => jiraMayApprove(user.id, t) };
}

/**
 * Whether the account is in the run's workspace, decided from one list of workspaces (`list`, read once): an admin is everywhere; a
 * provider account has the workspaces its groups give, or its own one, that are in the list (a workspace that is not listed is
 * dropped, never read as "default"); any other account is in the workspaces that list it, else in "default".
 */
function inWorkspace(user: User, workspace: string, list: readonly { id: string; members: readonly string[] }[]): boolean {
  if (user.role === "admin") return true;
  const listed = (w: string): boolean => w === DEFAULT_WORKSPACE || list.some((x) => x.id === w);
  if (user.source === "provider") {
    const own = user.groupAccess ? user.groupAccess.workspaces : [user.workspace ?? DEFAULT_WORKSPACE];
    return own.filter(listed).includes(workspace);
  }
  const mine = list.filter((x) => x.members.includes(user.id)).map((x) => x.id);
  return (mine.length > 0 ? mine : [DEFAULT_WORKSPACE]).includes(workspace);
}

/**
 * Whether this Foundry account may approve the run described by `t`, as on the run page: an active person account, in the run's
 * workspace, with the `approve` permission at the run owner's repository, the four-eyes rule, GitHub write access to that
 * repository (when platform access is on) and the access decider's answer. Any error is "no".
 */
export async function jiraMayApprove(userId: string, t: JiraApproveTarget): Promise<boolean> {
  return mayActOnRun(userId, t, true);
}

/**
 * Whether this Foundry account may answer the questions of the run described by `t` (#1747 review). The same right, workspace, platform
 * and access-decider checks as the run page's answer (`approve` permission, which the run page's answer uses too), without the
 * four-eyes rule: answering is not approving. The caller also checks that the account is the run's owner.
 */
export async function jiraMayAnswer(userId: string, t: JiraApproveTarget): Promise<boolean> {
  return mayActOnRun(userId, t, false);
}

async function mayActOnRun(userId: string, t: JiraApproveTarget, fourEyes: boolean): Promise<boolean> {
  try {
    const user = getUser(userId);
    if (!user || user.status !== "active" || user.kind === "service") return false;
    const supplied = suppliedWorkspaces();
    if (supplied && !supplied.ok) return false;
    const list = supplied ? supplied.list : loadConfig().workspaces;
    if (!inWorkspace(user, t.workspace, list)) return false;
    const rec = t.repo === undefined ? undefined : findOwnedProject(t.owner, t.repo);
    if (!permissionsAt(user, rec ? targetOfRepo(rec) : { workspace: t.workspace }, roleMap()).has("approve")) return false;
    if (fourEyes && approvalRefusal(t.config, user, t.owner) !== undefined) return false;
    // the cache entry of this approver for the owner's record: read on demand (the approver's own records are not the ones that matter)
    const platform = rec ? { rec } : t.repo === undefined ? undefined : { name: t.repo };
    if (!(await refreshStream(user, platform, "write"))) return false;
    return await answered(() => allowedAt(user, "approve", () => placesOfRun({ githubRepo: t.repo, owner: t.owner, workspace: t.workspace })), { fresh: true });
  } catch {
    return false;
  }
}
