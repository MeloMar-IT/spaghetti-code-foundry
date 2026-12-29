import { userByJiraAccount } from "../auth/users.js";
import type { JiraPerson } from "../queue/jira-replies.js";

/**
 * The Foundry account a Jira account is mapped to (#1947), for the replies of the Jira watcher (#1948). Only an active person account
 * counts: a blocked account is as good as not mapped. `mayApprove` stays false until approvals are read from Jira.
 * An unreadable accounts file throws, so the caller waits and nothing is taken as "not mapped".
 */
export function jiraPersonOf(accountId: string): JiraPerson | undefined {
  const user = userByJiraAccount(accountId);
  if (!user || user.status !== "active") return undefined;
  return { userId: user.id, name: user.name, mayApprove: false };
}
